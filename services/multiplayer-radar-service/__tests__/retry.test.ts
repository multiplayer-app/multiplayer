import logger from '@multiplayer/logger'
import { retryWithBackoff } from '../src/libs/retry'

jest.mock('@multiplayer/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}))

const failing = (times: number) => {
  let calls = 0
  const attempt = jest.fn(async () => {
    calls++
    if (calls <= times) {
      throw new Error(`failure ${calls}`)
    }
  })
  return attempt
}

const loggedDelays = () => (logger.error as jest.Mock).mock.calls.map(([, msg]) => msg.match(/retrying in ([\d.]+)s/)?.[1])

describe('retryWithBackoff', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('resolves true once an attempt succeeds', async () => {
    const attempt = failing(2)

    await expect(retryWithBackoff(attempt, { name: 'test', isCurrent: () => true, initialDelayMs: 1 }))
      .resolves.toBe(true)
    expect(attempt).toHaveBeenCalledTimes(3)
  })

  test('doubles the delay between attempts up to the maximum', async () => {
    const attempt = failing(4)

    await retryWithBackoff(attempt, { name: 'test', isCurrent: () => true, initialDelayMs: 5, maxDelayMs: 20 })

    expect(loggedDelays()).toEqual(['0.005', '0.01', '0.02', '0.02'])
  })

  test('rejects with the last error once the deadline has passed', async () => {
    const attempt = failing(Infinity)

    await expect(retryWithBackoff(attempt, {
      name: 'test',
      isCurrent: () => true,
      deadlineMs: 200,
      initialDelayMs: 50,
    })).rejects.toThrow(/failure \d+/)
    // Waits of 50ms and 100ms fit in 200ms, the next (200ms) can't: 3 attempts, or 2
    // if the first wait overran by 50ms or more on a busy machine
    expect(attempt.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(attempt.mock.calls.length).toBeLessThanOrEqual(3)
  })

  test('stops without an error once it is no longer current', async () => {
    let current = true
    const attempt = jest.fn(async () => {
      current = false
      throw new Error('failure')
    })

    await expect(retryWithBackoff(attempt, { name: 'test', isCurrent: () => current, initialDelayMs: 1 }))
      .resolves.toBe(false)
    expect(attempt).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })

  test('makes no attempt when not current to begin with', async () => {
    const attempt = jest.fn(async () => undefined)

    await expect(retryWithBackoff(attempt, { name: 'test', isCurrent: () => false }))
      .resolves.toBe(false)
    expect(attempt).not.toHaveBeenCalled()
  })
})
