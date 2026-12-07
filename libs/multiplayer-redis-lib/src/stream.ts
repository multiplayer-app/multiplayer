import crypto from 'crypto'
import os from 'os'
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  propagation,
  trace,
} from '@opentelemetry/api'
import logger from '@multiplayer/logger'
import type { RedisClient } from './index'

// Events over a Redis stream: every consumer group gets every message, and within a group one
// consumer (replica) handles it. Uses only what Redis 5.0 has.

const DATA_FIELD = 'data'
const PENDING_PAGE_SIZE = 100
const ERROR_BACKOFF_MS = 1000
// Times the handler is called for a message before the message is dropped
const ATTEMPTS = 2
// Times a message is taken over from a dead consumer before it is dropped
const MAX_DELIVERIES = 3
// How long stop() waits for the messages in hand
const STOP_TIMEOUT_MS = 10 * 1000

const tracer = trace.getTracer('@multiplayer/redis')

export interface StreamPublishOptions {
  // The stream keeps about this many of its latest messages, handled or not: a group that is
  // further behind than this loses the oldest ones
  maxLength?: number
  // A publish fails after this long, so that a stalled Redis does not hold its caller
  timeoutMs?: number
}

export interface StreamMessageInfo {
  id: string
  // Since the message was published, by the Redis clock against this process's
  ageMs: number
}

export interface StreamConsumeOptions<T = any> {
  key: string
  group: string
  handler: (message: T, info: StreamMessageInfo) => unknown
  // Messages handled at once by this consumer
  concurrency?: number
  // A message whose handling (retry included) takes longer is given up on: the handler is not
  // cancelled, but its slot is freed and the message is not delivered again. Has to be well
  // under claimIdleMs.
  handlerTimeoutMs?: number
  // How long a read waits for a message, which is also how long stop() can take when idle
  blockMs?: number
  // A consumer that has not finished a message, or not read at all, for this long is dead:
  // its messages are taken over and it is removed from the group
  claimIdleMs?: number
  claimIntervalMs?: number
}

export interface StreamConsumer {
  // Finishes the messages in hand, then closes the consumer's connection
  stop: () => Promise<void>
}

export interface StreamGroupStats {
  // Messages the stream holds, handled or not
  length: number
  // Delivered to a consumer and not finished
  pending: number
  // Not delivered yet. Redis 7.0 and later; missing also when Redis cannot tell.
  lag?: number
  consumers: number
}

interface StreamEntry {
  id: string
  message: Record<string, string>
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const idAfter = (id: string): string => {
  const [ms, seq] = id.split('-')

  return `${ms}-${Number(seq) + 1}`
}

export const publish = async (
  client: RedisClient,
  key: string,
  message: unknown,
  { maxLength = 10000, timeoutMs = 5000 }: StreamPublishOptions = {},
): Promise<string> => {
  const fields: Record<string, string> = { [DATA_FIELD]: JSON.stringify(message) }

  // The publisher's trace context (traceparent, tracestate, baggage), each as a field of its own
  propagation.inject(context.active(), fields)

  // The client's own timeout only covers a command it has not sent yet (it is not connected);
  // one that was sent to a Redis that does not answer needs the deadline here. Such a publish
  // may still go through later.
  let timer: NodeJS.Timeout | undefined

  try {
    return await Promise.race([
      client.withCommandOptions({ timeout: timeoutMs }).xAdd(
        key,
        '*',
        fields,
        { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: maxLength } },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`[REDIS] Publishing to ${key} timed out after ${timeoutMs} ms`)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Undefined when the stream or the group does not exist (yet)
export const groupStats = async (
  client: RedisClient,
  key: string,
  group: string,
): Promise<StreamGroupStats | undefined> => {
  try {
    const [groups, length] = await Promise.all([client.xInfoGroups(key), client.xLen(key)])
    const info = groups.find(({ name }) => String(name) === group)

    if (!info) {
      return undefined
    }

    return {
      length: Number(length),
      pending: Number(info.pending),
      consumers: Number(info.consumers),
      ...typeof info.lag === 'number' ? { lag: info.lag } : {},
    }
  } catch (err: any) {
    if (/no such key/i.test(err?.message)) {
      return undefined
    }

    throw err
  }
}

// `reader` blocks in its reads, so it must be this consumer's own. Everything else (acks,
// takeovers) goes through `commands`, a connection that is never blocked: on the reader an ack
// would wait behind the read in progress.
export const consume = <T = any>(
  reader: RedisClient,
  commands: () => RedisClient,
  {
    key,
    group,
    handler,
    concurrency = 1,
    handlerTimeoutMs = 2 * 60 * 1000,
    blockMs = 2000,
    claimIdleMs = 5 * 60 * 1000,
    claimIntervalMs = 30 * 1000,
  }: StreamConsumeOptions<T>,
): StreamConsumer => {
  const consumer = `${os.hostname()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  const inHand = new Set<Promise<void>>()
  let stopped = false
  let stopping: Promise<void> | undefined
  let nextClaimAt = 0

  // From the start of the stream: a group created after the first messages still gets them
  const createGroup = async () => {
    try {
      await commands().xGroupCreate(key, group, '0', { MKSTREAM: true })
    } catch (err: any) {
      if (!/BUSYGROUP/.test(err?.message)) {
        throw err
      }
    }
  }

  const handle = async ({ id, message }: StreamEntry) => {
    const startedAt = Date.now()
    const info: StreamMessageInfo = { id, ageMs: Math.max(0, startedAt - Number(id.split('-')[0])) }
    let givenUp = false
    let timer: NodeJS.Timeout | undefined

    // A span of the publisher's trace
    const attempts = () => tracer.startActiveSpan(
      `${key} process`,
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          'messaging.system': 'redis',
          'messaging.operation': 'process',
          'messaging.destination.name': key,
          'messaging.consumer.group.name': group,
          'messaging.message.id': id,
        },
      },
      propagation.extract(ROOT_CONTEXT, message),
      async (span): Promise<'handled' | 'failed'> => {
        try {
          for (let attempt = 1; attempt <= ATTEMPTS && !givenUp; attempt += 1) {
            try {
              await handler(JSON.parse(message[DATA_FIELD]), info)

              return 'handled'
            } catch (err: any) {
              span.recordException(err)
              logger.error({ err, key, group, id, attempt }, '[REDIS] Failed to handle stream message')
            }
          }

          span.setStatus({ code: SpanStatusCode.ERROR })

          return 'failed'
        } finally {
          span.end()
        }
      },
    )

    const outcome = await Promise.race([
      attempts(),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), handlerTimeoutMs)
      }),
    ])
    clearTimeout(timer)

    if (outcome === 'timeout') {
      // Not handled again, here or by another consumer: its handler may still be running
      givenUp = true
      logger.error({ key, group, id, handlerTimeoutMs }, '[REDIS] Gave up on a stream message: handler timed out')
    }

    await commands().xAck(key, group, id)
    logger.debug({ key, group, id, outcome, ms: Date.now() - startedAt, ageMs: info.ageMs }, '[REDIS] Stream message done')
  }

  const start = (entry: StreamEntry) => {
    const task: Promise<void> = handle(entry)
      // The message stays pending and is taken over once it has been idle for claimIdleMs
      .catch(err => logger.error({ err, key, group, id: entry.id }, '[REDIS] Failed to finish stream message'))
      .finally(() => inHand.delete(task))

    inHand.add(task)
  }

  // Consumers that died leave a record in the group, and whatever they had in hand
  const removeDeadConsumers = async () => {
    for (const { name, pending, idle } of await commands().xInfoConsumers(key, group)) {
      // With something pending it stays until its messages have been taken over
      if (String(name) !== consumer && Number(pending) === 0 && Number(idle) >= claimIdleMs) {
        await commands().xGroupDelConsumer(key, group, String(name))
      }
    }
  }

  const claimAbandoned = async (limit: number): Promise<StreamEntry[]> => {
    const claimable: string[] = []
    const dropped: string[] = []
    let from = '-'

    // All of the pending list, a page at a time: those of live consumers come first when they
    // are older
    while (claimable.length < limit) {
      const page = await commands().xPendingRange(key, group, from, '+', PENDING_PAGE_SIZE)

      for (const entry of page) {
        if (entry.millisecondsSinceLastDelivery < claimIdleMs) {
          continue
        }

        if (entry.deliveriesCounter >= MAX_DELIVERIES) {
          dropped.push(entry.id)
        } else if (claimable.length < limit) {
          claimable.push(entry.id)
        }
      }

      if (page.length < PENDING_PAGE_SIZE) {
        break
      }

      from = idAfter(page[page.length - 1].id)
    }

    if (dropped.length) {
      logger.error({ key, group, ids: dropped }, '[REDIS] Dropped stream messages no consumer finished')
      await commands().xAck(key, group, dropped)
    }

    if (!claimable.length) {
      return []
    }

    // Skips what another consumer has claimed meanwhile. Redis before 7.0 answers null for
    // a message the stream no longer has; it is dropped above once its deliveries run out.
    const claimed = await commands().xClaim(key, group, consumer, claimIdleMs, claimable)

    return claimed.filter(Boolean) as unknown as StreamEntry[]
  }

  const read = async (limit: number): Promise<StreamEntry[]> => {
    if (Date.now() >= nextClaimAt) {
      nextClaimAt = Date.now() + claimIntervalMs
      await removeDeadConsumers()
        .catch(err => logger.error({ err, key, group }, '[REDIS] Failed to remove dead stream consumers'))
      const claimed = await claimAbandoned(limit)

      if (claimed.length) {
        // There may be more than there was room for
        if (claimed.length >= limit) {
          nextClaimAt = 0
        }

        return claimed
      }
    }

    const streams = await reader.xReadGroup(group, consumer, { key, id: '>' }, {
      COUNT: limit,
      BLOCK: blockMs,
    }) as { messages: StreamEntry[] }[] | null

    return streams?.[0]?.messages || []
  }

  const run = async () => {
    let groupCreated = false

    while (!stopped) {
      try {
        if (!reader.isOpen) {
          await reader.connect()
        }

        if (!groupCreated) {
          await createGroup()
          groupCreated = true
          logger.info({ key, group, consumer }, '[REDIS] Consuming stream')
        }

        // A slot frees as soon as its message is done: one slow message does not hold the rest
        if (inHand.size >= concurrency) {
          await Promise.race(inHand)
          continue
        }

        (await read(concurrency - inHand.size)).forEach(start)
      } catch (err: any) {
        if (stopped) {
          break
        }

        // The stream was deleted or evicted, and its groups with it
        if (/NOGROUP/.test(err?.message)) {
          groupCreated = false
        }

        logger.error({ err, key, group }, '[REDIS] Failed to consume stream')
        await sleep(ERROR_BACKOFF_MS)
      }
    }
  }

  const running = run()

  const stop = (): Promise<void> => {
    stopped = true
    stopping ||= (async () => {
      const finished = await Promise.race([
        running.then(() => Promise.all(inHand)).then(() => true),
        sleep(STOP_TIMEOUT_MS).then(() => false),
      ])

      try {
        // Removing a consumer discards what is pending for it, so only once nothing is: after
        // a clean finish. Otherwise its messages are taken over, and removeDeadConsumers of
        // another consumer removes it then.
        if (finished) {
          await commands().xGroupDelConsumer(key, group, consumer)
        }
      } catch (err) {
        logger.error({ err, key, group }, '[REDIS] Failed to remove stream consumer')
      }

      if (reader.isOpen) {
        reader.destroy()
      }
    })()

    return stopping
  }

  return { stop }
}
