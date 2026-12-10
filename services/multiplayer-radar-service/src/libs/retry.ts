import logger from '@multiplayer/logger'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export interface RetryOptions {
  // Used in the log line for each failed attempt
  name: string
  // Checked before every attempt and after every failure: once it returns false
  // (superseded, shutting down) the retries stop without an error
  isCurrent: () => boolean
  // Stop retrying and reject with the last error once this long has passed since the
  // first attempt. Without it, retries go on for as long as isCurrent() holds.
  deadlineMs?: number
  initialDelayMs?: number
  maxDelayMs?: number
}

/**
 * Runs attempt until it succeeds, waiting 1s, 2s, 4s... (up to maxDelayMs) between
 * failures. Resolves true once an attempt succeeds, false once isCurrent() turns false,
 * and rejects with the last error if the deadline passes first.
 */
export const retryWithBackoff = async (
  attempt: () => Promise<void>,
  { name, isCurrent, deadlineMs, initialDelayMs = 1000, maxDelayMs = 30000 }: RetryOptions,
): Promise<boolean> => {
  const startedAt = Date.now()

  for (let delay = initialDelayMs; ; delay = Math.min(delay * 2, maxDelayMs)) {
    if (!isCurrent()) {
      return false
    }
    try {
      await attempt()
      return true
    } catch (err) {
      if (!isCurrent()) {
        return false
      }
      if (deadlineMs !== undefined && Date.now() - startedAt + delay > deadlineMs) {
        throw err
      }
      logger.error(err, `${name} failed to start, retrying in ${delay / 1000}s`)
      await sleep(delay)
    }
  }
}
