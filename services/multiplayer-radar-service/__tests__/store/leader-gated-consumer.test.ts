import { LeaderGatedConsumer, type LeaderGatedConsumerOptions } from '../../src/store/leader-gated-consumer'

jest.mock('@multiplayer/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const waitFor = async (condition: () => boolean, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time')
    }
    await sleep(2)
  }
}

// A consumer whose start and stop record what ran, and in which order. A start can
// be held until release() so leadership can change while it is in progress.
const createConsumer = ({ failFirstStarts = 0, holdStarts = false } = {}) => {
  const state = {
    events: [] as string[],
    starts: 0,
    running: false,
    active: 0,
    maxActive: 0,
  }
  const held: Array<() => void> = []
  const begin = (name: string) => {
    state.events.push(`${name}:begin`)
    state.active++
    state.maxActive = Math.max(state.maxActive, state.active)
  }
  const end = (name: string) => {
    state.events.push(`${name}:end`)
    state.active--
  }

  const start = async () => {
    state.starts++
    begin('start')
    try {
      if (holdStarts) {
        await new Promise<void>(resolve => held.push(resolve))
      } else {
        await sleep(1)
      }
      if (state.starts <= failFirstStarts) {
        throw new Error(`start ${state.starts} failed`)
      }
      state.running = true
    } finally {
      end('start')
    }
  }
  const stop = async () => {
    begin('stop')
    await sleep(1)
    state.running = false
    end('stop')
  }
  const release = () => held.splice(0).forEach(resolve => resolve())

  return { state, start, stop, release }
}

const createGated = (
  consumer: ReturnType<typeof createConsumer>,
  options: Partial<LeaderGatedConsumerOptions> = {},
) => new LeaderGatedConsumer({
  name: 'test consumer',
  start: consumer.start,
  stop: consumer.stop,
  isLeader: () => true,
  shouldRetry: () => true,
  restartDelayMs: 20,
  initialRetryDelayMs: 5,
  maxRetryDelayMs: 5,
  ...options,
})

describe('LeaderGatedConsumer', () => {
  test('starts the consumer when leadership is gained', async () => {
    const consumer = createConsumer()
    const gated = createGated(consumer)

    gated.onGain()
    await gated.settled()

    expect(consumer.state.running).toBe(true)
    expect(consumer.state.starts).toBe(1)
  })

  test('retries a failed start until it succeeds', async () => {
    const consumer = createConsumer({ failFirstStarts: 2 })
    const gated = createGated(consumer)

    gated.onGain()
    await waitFor(() => consumer.state.running)

    expect(consumer.state.starts).toBe(3)
  })

  test('makes a single attempt when retries are off', async () => {
    const consumer = createConsumer({ failFirstStarts: 1 })
    const gated = createGated(consumer, { shouldRetry: () => false })

    gated.onGain()
    await gated.settled()
    await sleep(30)

    expect(consumer.state.starts).toBe(1)
    expect(consumer.state.running).toBe(false)
  })

  test('stops retrying once leadership is lost, and stops the consumer', async () => {
    const consumer = createConsumer({ failFirstStarts: Infinity })
    const gated = createGated(consumer)

    gated.onGain()
    await waitFor(() => consumer.state.starts >= 2)
    gated.onLoss()
    await gated.settled()
    const startsAtLoss = consumer.state.starts
    await sleep(30)

    expect(consumer.state.starts).toBe(startsAtLoss)
    expect(consumer.state.events[consumer.state.events.length - 1]).toBe('stop:end')
  })

  test('a start superseded before it runs does nothing', async () => {
    const consumer = createConsumer()
    const gated = createGated(consumer)

    gated.onGain()
    gated.onLoss()
    await gated.settled()

    expect(consumer.state.starts).toBe(0)
    expect(consumer.state.events).toEqual(['stop:begin', 'stop:end'])
  })

  test('losing and regaining leadership during a start never overlaps a start with a stop, and ends running', async () => {
    const consumer = createConsumer({ holdStarts: true })
    const gated = createGated(consumer)

    gated.onGain()
    await waitFor(() => consumer.state.starts === 1)
    gated.onLoss()
    gated.onGain()
    // The first start is still in progress: the stop and the second start wait for it
    expect(consumer.state.events).toEqual(['start:begin'])

    consumer.release()
    await waitFor(() => consumer.state.starts === 2)
    consumer.release()
    await gated.settled()

    expect(consumer.state.events).toEqual([
      'start:begin', 'start:end',
      'stop:begin', 'stop:end',
      'start:begin', 'start:end',
    ])
    expect(consumer.state.maxActive).toBe(1)
    expect(consumer.state.running).toBe(true)
  })

  test('restarts the consumer after the delay when it stops for good while leader', async () => {
    const consumer = createConsumer()
    const gated = createGated(consumer)

    gated.onGain()
    await gated.settled()
    consumer.state.running = false // kafkajs disconnected it
    gated.onCrash(new Error('not retriable'))
    await sleep(5)
    expect(consumer.state.starts).toBe(1)

    await waitFor(() => consumer.state.running)
    expect(consumer.state.starts).toBe(2)
  })

  test('ignores a crash when not leader, or when retries are off', async () => {
    const notLeader = createConsumer()
    createGated(notLeader, { isLeader: () => false }).onCrash(new Error('not retriable'))
    const noRetries = createConsumer()
    createGated(noRetries, { shouldRetry: () => false }).onCrash(new Error('not retriable'))
    await sleep(40)

    expect(notLeader.state.starts).toBe(0)
    expect(noRetries.state.starts).toBe(0)
  })

  test('settled() waits for a start that is in progress at shutdown', async () => {
    const consumer = createConsumer({ holdStarts: true })
    const gated = createGated(consumer)

    gated.onGain()
    await waitFor(() => consumer.state.starts === 1)
    gated.shutdown()
    let settled = false
    const settling = gated.settled().then(() => { settled = true })
    await sleep(20)
    expect(settled).toBe(false)

    consumer.release()
    await settling
    expect(consumer.state.events).toEqual(['start:begin', 'start:end'])
  })

  test('makes no further attempts after shutdown', async () => {
    const consumer = createConsumer({ failFirstStarts: Infinity })
    const gated = createGated(consumer)

    gated.onGain()
    await waitFor(() => consumer.state.starts >= 1)
    gated.shutdown()
    await gated.settled()
    const startsAtShutdown = consumer.state.starts
    await sleep(30)

    expect(consumer.state.starts).toBe(startsAtShutdown)
  })
})
