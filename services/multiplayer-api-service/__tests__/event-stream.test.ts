import redis from '@multiplayer/redis'

// The transport of the events this service publishes (libs/multiplayer-redis-lib/src/stream.ts),
// against a real Redis. It is tested here because the libs have no test run of their own.

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const until = async (check: () => unknown, what: string, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (await check()) {
      return
    }

    await sleep(25)
  }

  throw new Error(`Timed out waiting for: ${what}`)
}

const FAST = { blockMs: 100 }

describe('event stream', () => {
  let client: Awaited<ReturnType<typeof redis.connect>>
  let key: string
  let consumers: { stop: () => Promise<void> }[] = []

  const consume = (options: Omit<Parameters<typeof redis.consumeStream>[0], 'key'>) => {
    const consumer = redis.consumeStream({ ...FAST, key, ...options })
    consumers.push(consumer)

    return consumer
  }

  // Undefined until the consumer has created its group
  const pending = async (group: string) => {
    try {
      return (await client.xPending(key, group)).pending
    } catch (err: any) {
      if (/NOGROUP/.test(err?.message)) {
        return undefined
      }

      throw err
    }
  }

  beforeAll(async () => {
    client = await redis.connect()
  })

  beforeEach(() => {
    key = `test:events:${Date.now()}:${Math.random().toString(36).slice(2)}`
  })

  afterEach(async () => {
    await Promise.all(consumers.map(consumer => consumer.stop()))
    consumers = []
    await client.del(key)
  })

  afterAll(async () => {
    await redis.disconnect()
  })

  test('every group gets every message, and the consumers of a group share them', async () => {
    const a1: number[] = []
    const a2: number[] = []
    const b: number[] = []

    consume({ group: 'a', handler: ({ n }) => { a1.push(n) } })
    consume({ group: 'a', handler: ({ n }) => { a2.push(n) } })
    consume({ group: 'b', concurrency: 5, handler: ({ n }) => { b.push(n) } })

    for (let n = 0; n < 50; n += 1) {
      await redis.publishToStream(key, { n, nested: { at: new Date() } })
    }

    await until(() => a1.length + a2.length === 50 && b.length === 50, 'both groups to get 50 messages')

    const all = [...Array(50).keys()]
    expect([...a1, ...a2].sort((x, y) => x - y)).toEqual(all)
    expect([...b].sort((x, y) => x - y)).toEqual(all)
  })

  test('a group created after messages were published still gets them', async () => {
    await redis.publishToStream(key, { n: 1 })
    const got: number[] = []

    consume({ group: 'late', handler: ({ n }) => { got.push(n) } })

    await until(() => got.length === 1, 'the earlier message')
  })

  test('tells the handler the message id and age', async () => {
    const infos: { id: string, ageMs: number }[] = []
    const id = await redis.publishToStream(key, { n: 1 })

    await sleep(300)
    consume({ group: 'a', handler: (_, info) => { infos.push(info) } })
    await until(() => infos.length === 1, 'the message')

    expect(infos[0].id).toBe(id)
    expect(infos[0].ageMs).toBeGreaterThanOrEqual(250)
    expect(infos[0].ageMs).toBeLessThan(5000)
  })

  test('a slow message does not hold the ones after it', async () => {
    const done: number[] = []
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })

    consume({
      group: 'a',
      concurrency: 2,
      handler: async ({ n }) => {
        if (n === 0) {
          await held
        }

        done.push(n)
      },
    })

    for (let n = 0; n < 6; n += 1) {
      await redis.publishToStream(key, { n })
    }

    // 1..5 go through the one free slot while 0 holds the other
    await until(() => done.length === 5, 'the messages after the slow one', 3000)
    expect(done).not.toContain(0)

    release()
    await until(() => done.includes(0), 'the slow message')
    await until(async () => await pending('a') === 0, 'nothing pending')
  })

  test('never handles more messages at once than its concurrency', async () => {
    let running = 0
    let most = 0
    let done = 0

    consume({
      group: 'a',
      concurrency: 3,
      handler: async () => {
        running += 1
        most = Math.max(most, running)
        await sleep(20)
        running -= 1
        done += 1
      },
    })

    for (let n = 0; n < 30; n += 1) {
      await redis.publishToStream(key, { n })
    }

    await until(() => done === 30, 'all messages')
    expect(most).toBe(3)
  })

  test('gives up on a message whose handler does not finish, and does not run it again', async () => {
    const calls: Record<number, number> = {}

    consume({
      group: 'a',
      handlerTimeoutMs: 200,
      claimIdleMs: 400,
      claimIntervalMs: 100,
      handler: ({ n }) => {
        calls[n] = (calls[n] || 0) + 1

        return n === 0 ? new Promise(() => undefined) : undefined
      },
    })

    await redis.publishToStream(key, { n: 0 })
    await redis.publishToStream(key, { n: 1 })

    await until(() => calls[1] === 1, 'the message after the stuck one', 3000)
    await until(async () => await pending('a') === 0, 'nothing pending')
    // Long enough for a takeover, had the message been left pending
    await sleep(800)
    expect(calls[0]).toBe(1)
  })

  test('calls a failing handler once more, then drops the message', async () => {
    const calls: Record<number, number> = {}

    consume({
      group: 'a',
      handler: ({ n }) => {
        calls[n] = (calls[n] || 0) + 1

        if (n === 0 && calls[n] === 1) {
          throw new Error('fails once')
        }

        if (n === 1) {
          throw new Error('fails always')
        }
      },
    })

    for (let n = 0; n < 3; n += 1) {
      await redis.publishToStream(key, { n })
    }

    await until(() => calls[2] === 1, 'the message after the failing ones')
    await until(async () => await pending('a') === 0, 'nothing pending')
    expect(calls).toEqual({ 0: 2, 1: 2, 2: 1 })
  })

  test('takes over the messages of a dead consumer, however many are pending before them', async () => {
    await client.xGroupCreate(key, 'a', '0', { MKSTREAM: true })

    for (let n = 0; n < 130; n += 1) {
      await redis.publishToStream(key, { n })
    }

    // The first 120 are in the hands of a live consumer; the last 10 were left by a dead one
    await client.xReadGroup('a', 'live', { key, id: '>' }, { COUNT: 120 })
    const abandoned = await client.xReadGroup('a', 'dead', { key, id: '>' }, { COUNT: 10 }) as any
    const abandonedIds = abandoned[0].messages.map(({ id }) => id)
    await client.xClaim(key, 'a', 'dead', 0, abandonedIds, { IDLE: 60 * 1000 })

    const got: number[] = []
    consume({
      group: 'a',
      concurrency: 4,
      claimIdleMs: 30 * 1000,
      claimIntervalMs: 100,
      handler: ({ n }) => { got.push(n) },
    })

    await until(() => got.length === 10, 'the abandoned messages', 5000)
    expect([...got].sort((x, y) => x - y)).toEqual([120, 121, 122, 123, 124, 125, 126, 127, 128, 129])
    expect(await pending('a')).toBe(120)
  })

  test('drops a message that was taken over too many times', async () => {
    await client.xGroupCreate(key, 'a', '0', { MKSTREAM: true })
    await redis.publishToStream(key, { n: 0 })
    const read = await client.xReadGroup('a', 'dead', { key, id: '>' }, { COUNT: 1 }) as any
    await client.xClaim(key, 'a', 'dead', 0, read[0].messages[0].id, { IDLE: 60 * 1000, RETRYCOUNT: 3 })

    const got: number[] = []
    consume({ group: 'a', claimIdleMs: 30 * 1000, claimIntervalMs: 100, handler: ({ n }) => { got.push(n) } })

    await until(async () => await pending('a') === 0, 'the message to be dropped')
    expect(got).toEqual([])
  })

  test('removes the consumers that are gone, once nothing is pending for them', async () => {
    await client.xGroupCreate(key, 'a', '0', { MKSTREAM: true })
    await redis.publishToStream(key, { n: 0 })
    await redis.publishToStream(key, { n: 1 })
    // One died with a message in hand, the other with none
    await client.xReadGroup('a', 'dead-busy', { key, id: '>' }, { COUNT: 1 })
    await client.xReadGroup('a', 'dead-idle', { key, id: '>' }, { COUNT: 1 })
    await client.xAck(key, 'a', (await client.xPendingRange(key, 'a', '-', '+', 10, { consumer: 'dead-idle' }))[0].id)

    const got: number[] = []
    consume({ group: 'a', claimIdleMs: 400, claimIntervalMs: 100, handler: ({ n }) => { got.push(n) } })

    await until(
      async () => (await client.xInfoConsumers(key, 'a')).length === 1,
      'only the live consumer to be left',
    )
    // The one with a message in hand went only after its message was taken over
    expect(got).toEqual([0])
  })

  test('recovers when the stream is deleted', async () => {
    const got: number[] = []

    consume({ group: 'a', handler: ({ n }) => { got.push(n) } })
    await redis.publishToStream(key, { n: 0 })
    await until(() => got.length === 1, 'the first message')

    await client.del(key)
    await sleep(300)
    await redis.publishToStream(key, { n: 1 })

    await until(() => got.includes(1), 'a message after the stream was deleted')
  })

  test('stop() finishes the messages in hand and takes the consumer out of its group', async () => {
    const done: number[] = []
    const consumer = consume({
      group: 'a',
      concurrency: 2,
      handler: async ({ n }) => {
        await sleep(300)
        done.push(n)
      },
    })

    await redis.publishToStream(key, { n: 0 })
    await redis.publishToStream(key, { n: 1 })
    await until(async () => await pending('a') === 2, 'both messages to be in hand')

    await consumer.stop()

    expect([...done].sort()).toEqual([0, 1])
    expect(await pending('a')).toBe(0)
    expect(await client.xInfoConsumers(key, 'a')).toEqual([])

    await redis.publishToStream(key, { n: 2 })
    await sleep(300)
    expect(done).not.toContain(2)
  })

  test('reports how far behind a group is', async () => {
    expect(await redis.getStreamGroupStats(key, 'a')).toBeUndefined()

    await client.xGroupCreate(key, 'a', '0', { MKSTREAM: true })
    expect(await redis.getStreamGroupStats(key, 'missing')).toBeUndefined()

    for (let n = 0; n < 3; n += 1) {
      await redis.publishToStream(key, { n })
    }

    await client.xReadGroup('a', 'reader', { key, id: '>' }, { COUNT: 1 })

    const stats = await redis.getStreamGroupStats(key, 'a')
    expect(stats).toMatchObject({ length: 3, pending: 1, consumers: 1 })

    // Redis tells the lag from 7.0
    if (stats?.lag !== undefined) {
      expect(stats.lag).toBe(2)
    }
  })

  test('keeps the stream to about its maximum length', async () => {
    for (let n = 0; n < 3000; n += 1) {
      await redis.publishToStream(key, { n }, { maxLength: 100 })
    }

    expect(await client.xLen(key)).toBeLessThan(1000)
  })
})
