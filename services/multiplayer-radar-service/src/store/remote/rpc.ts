import crypto from 'crypto'
import redis, { client as redisClient, type RedisClient } from '@multiplayer/redis'
import logger from '@multiplayer/logger'
import { REDIS_STORE_RPC_KEY } from '../../config'

// Request/reply between replicas over Redis lists. Followers push requests to one list, and
// whichever replica is serving (the leader) pops them, so a request needs no replica address.
// The reply goes to a list of the requesting replica.
//
// A blocking pop holds its connection, so the serving loop and the reply loop each have
// a connection of their own; requests and replies are pushed on the shared one.

const BLOCK_SECONDS = 1
const ERROR_BACKOFF_MS = 1000
// A reply nobody takes (its replica is gone) goes with its list
const REPLY_TTL_SECONDS = 60
// A request list nobody serves goes too; a request older than its deadline is not run anyway
const REQUEST_TTL_SECONDS = 15 * 60

interface RpcRequest {
  id: string
  replyTo: string
  // The requester stops waiting then (its clock), and may send the request again
  deadline: number
  payload: unknown
}

interface RpcReply {
  id: string
  result?: unknown
  error?: { message: string, name?: string }
}

export class RpcTimeoutError extends Error {
  constructor() {
    super(`[STORE] RPC timeout from ${REDIS_STORE_RPC_KEY}`)
    this.name = 'RpcTimeoutError'
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const replyKey = `${REDIS_STORE_RPC_KEY}:reply:${crypto.randomBytes(8).toString('hex')}`
const waiting = new Map<string, { resolve: (result: any) => void, reject: (err: Error) => void }>()
let replyClient: RedisClient | undefined

const takeReply = (raw: string) => {
  const { id, result, error }: RpcReply = JSON.parse(raw)
  const request = waiting.get(id)

  // Its request has timed out
  if (!request) {
    return
  }

  waiting.delete(id)

  if (error) {
    const err = new Error(error.message)

    if (error.name) {
      err.name = error.name
    }

    request.reject(err)
  } else {
    request.resolve(result)
  }
}

const listenForReplies = () => {
  if (replyClient) {
    return
  }

  const client = redis.createClient()
  replyClient = client

  void (async () => {
    while (replyClient === client) {
      try {
        if (!client.isOpen) {
          await client.connect()
        }

        const reply = await client.blPop(replyKey, BLOCK_SECONDS)

        if (reply) {
          takeReply(reply.element)
        }
      } catch (err) {
        if (replyClient !== client) {
          break
        }

        logger.error(err, '[STORE] Failed to read store RPC replies')
        await sleep(ERROR_BACKOFF_MS)
      }
    }
  })()
}

export const request = async <T>(payload: unknown, timeoutMs: number): Promise<T> => {
  listenForReplies()

  const id = crypto.randomBytes(8).toString('hex')
  const message: RpcRequest = { id, replyTo: replyKey, deadline: Date.now() + timeoutMs, payload }

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new RpcTimeoutError())
    }, timeoutMs)
    const settle = <V>(fn: (value: V) => void) => (value: V) => {
      clearTimeout(timer)
      fn(value)
    }

    waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })

    redisClient.multi()
      .rPush(REDIS_STORE_RPC_KEY, JSON.stringify(message))
      .expire(REDIS_STORE_RPC_KEY, REQUEST_TTL_SECONDS)
      .exec()
      .catch((err) => {
        waiting.delete(id)
        settle(reject)(err)
      })
  })
}

// Stops reading replies; requests still waiting time out
export const close = () => {
  const client = replyClient
  replyClient = undefined

  if (client?.isOpen) {
    client.destroy()
  }
}

export interface RpcServer {
  // Takes no more requests: one popped too late goes back to the list, and those in hand
  // still run to their replies
  stop: () => Promise<void>
}

export const serve = (
  handler: (payload: any) => Promise<unknown>,
  { concurrency = 10 }: { concurrency?: number } = {},
): RpcServer => {
  const client = redis.createClient()
  const inHand = new Set<Promise<void>>()
  let stopped = false

  const handle = async (raw: string) => {
    const { id, replyTo, deadline, payload }: RpcRequest = JSON.parse(raw)

    // Its requester has given up and may have sent it again: running it now would, for an
    // insert, store the rows twice
    if (Date.now() > deadline) {
      logger.warn({ id }, '[STORE-LEADER] Skipped a store RPC request past its deadline')
      return
    }

    let reply: RpcReply

    try {
      reply = { id, result: await handler(payload) }
    } catch (err: any) {
      reply = { id, error: { message: err?.message || String(err), name: err?.name } }
    }

    await redisClient.multi()
      .rPush(replyTo, JSON.stringify(reply))
      .expire(replyTo, REPLY_TTL_SECONDS)
      .exec()
  }

  const run = async () => {
    while (!stopped) {
      try {
        if (!client.isOpen) {
          await client.connect()
        }

        if (inHand.size >= concurrency) {
          await Promise.race(inHand)
          continue
        }

        const item = await client.blPop(REDIS_STORE_RPC_KEY, BLOCK_SECONDS)

        if (!item) {
          continue
        }

        if (stopped) {
          await redisClient.lPush(REDIS_STORE_RPC_KEY, item.element)
          break
        }

        const task: Promise<void> = handle(item.element)
          .catch(err => logger.error(err, '[STORE-LEADER] Failed to handle a store RPC request'))
          .finally(() => inHand.delete(task))
        inHand.add(task)
      } catch (err) {
        if (stopped) {
          break
        }

        logger.error(err, '[STORE-LEADER] Failed to read store RPC requests')
        await sleep(ERROR_BACKOFF_MS)
      }
    }
  }

  const running = run()

  const stop = async () => {
    stopped = true
    // Longer than a pop blocks; a loop that is still not back is waiting for Redis
    await Promise.race([running, sleep(BLOCK_SECONDS * 1000 + ERROR_BACKOFF_MS)])

    if (client.isOpen) {
      client.destroy()
    }
  }

  return { stop }
}
