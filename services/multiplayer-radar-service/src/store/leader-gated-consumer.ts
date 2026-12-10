import logger from '@multiplayer/logger'
import { retryWithBackoff } from '../libs/retry'

export interface LeaderGatedConsumerOptions {
  // Used in log lines
  name: string
  start: () => Promise<void>
  stop: () => Promise<void>
  isLeader: () => boolean
  // Whether a failed start is retried. When false a failed start is logged once and
  // left: a test that imports the app can gain leadership too, and no retry loop may
  // outlive it.
  shouldRetry: () => boolean
  // Pause before restarting after the consumer was stopped by an error kafkajs does
  // not retry
  restartDelayMs: number
  initialRetryDelayMs?: number
  maxRetryDelayMs?: number
}

/**
 * Keeps a consumer running exactly while this replica is the store leader (duckdb
 * mode), and never takes the process down: a replica that exited would hand
 * leadership to the next one, which would hit the same error and exit in turn.
 *
 * Leadership can change faster than the consumer starts and stops, so every change
 * gets a generation - a start meant for an earlier one does nothing - and starts and
 * stops run one at a time, in the order of the changes.
 */
export class LeaderGatedConsumer {
  private generation = 0
  private shutDown = false
  private ops: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: LeaderGatedConsumerOptions) {}

  onGain() {
    this.supervise(++this.generation)
  }

  onLoss() {
    this.generation++
    this.inOrder(this.options.stop)
      .catch(err => logger.error(err, `${this.options.name} failed to stop`))
  }

  // kafkajs stopped the consumer for good (an error it does not retry)
  onCrash(err: Error) {
    if (this.shutDown || !this.options.shouldRetry() || !this.options.isLeader()) {
      return
    }
    logger.error(err, `${this.options.name} stopped by an error kafkajs does not retry, restarting it in ${this.options.restartDelayMs / 1000}s`)
    const generation = ++this.generation
    setTimeout(() => this.supervise(generation), this.options.restartDelayMs)
  }

  // No further starts or restarts: the service is shutting down and stops the
  // consumer itself
  shutdown() {
    this.shutDown = true
    this.generation++
  }

  // Resolves once every start and stop requested so far has run
  async settled(): Promise<void> {
    await this.ops
  }

  private supervise(generation: number) {
    const isCurrent = () => !this.shutDown && generation === this.generation
    const attempt = () => this.inOrder(async () => {
      if (isCurrent()) {
        await this.options.start()
      }
    })

    if (!this.options.shouldRetry()) {
      attempt().catch(err => logger.error(err, `${this.options.name} failed to start`))
      return
    }
    retryWithBackoff(attempt, {
      name: this.options.name,
      isCurrent,
      initialDelayMs: this.options.initialRetryDelayMs,
      maxDelayMs: this.options.maxRetryDelayMs,
    }).catch(err => logger.error(err, `${this.options.name} supervision failed`))
  }

  private inOrder(op: () => Promise<void>): Promise<void> {
    const result = this.ops.then(op)
    this.ops = result.catch(() => undefined)
    return result
  }
}
