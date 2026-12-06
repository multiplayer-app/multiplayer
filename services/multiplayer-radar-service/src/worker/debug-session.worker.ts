import { DebugSessionModel, type IFinalizableDebugSession } from '@multiplayer/models'
import logger from '@multiplayer/logger'
import redis from '@multiplayer/redis'
import {
  DEBUG_SESSION_MAX_DURATION_SECONDS,
  DEBUG_SESSION_FINALIZE_INTERVAL_SECONDS,
  DEBUG_SESSION_FINALIZE_LEASE_SECONDS,
  DEBUG_SESSION_FINALIZE_MAX_ATTEMPTS,
  DEBUG_SESSION_FINALIZE_CONCURRENCY,
  DEBUG_SESSION_FINALIZE_STOP_TIMEOUT_MS,
  REDIS_DEBUG_SESSION_FINALIZE_TICK_LOCK,
  ANALYTICS_DB_ENGINE,
  SHUTDOWN_S3_CHECKPOINT_TIMEOUT_MS,
  SHUTDOWN_S3_CHECKPOINT_CONCURRENCY,
} from '../config'
import {
  DebugSessionService,
  ContinuousDebugSessionService,
} from '../services'
import { DebugSessionCache } from '../cache'
import * as StoreLeaderElection from '../store/leader-election'

export const moveDebugSessionDataFromChToS3 = async (debugSessionId: string) => {
  // The move reads the session through the cache: a copy from before it stopped (or, for a
  // continuous one, before its end moved) would leave the transfer unfinished or cut short
  await DebugSessionCache.unset(debugSessionId)

  const debugSession = await DebugSessionModel.findDebugSessionById(debugSessionId)

  if (!debugSession) {
    logger.error({ debugSessionId }, '[DEBUG-SESSION-WORKER] session not found')
    return
  }

  if (debugSession.continuousDebugSession) {
    await ContinuousDebugSessionService.moveContinuousDebugSessionDataFromChToS3(debugSessionId)
  } else {
    await DebugSessionService.moveDebugSessionDataFromChToS3(debugSessionId)
  }
}

// Finalizing a session = stopping it if it still runs (it reached its maximum duration), then
// moving its data to S3. Each session carries when that is due (`finalizeAt`, set where the
// session is created or stopped), and the replica in charge takes the due ones every few
// seconds. The deadline is data, not a timer or a Redis key-expired event: a restart loses
// nothing, a failed move is tried again, and no Redis server setting is involved.

const MAX_FINALIZED_PER_TICK = 100
const ADOPT_INTERVAL_MS = 10 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

let finalizeTick: Promise<number> | undefined
let finalizeStopping = false
let lastAdoptionAt = 0

const holdsSessionData = (): boolean => ANALYTICS_DB_ENGINE !== 'duckdb' || StoreLeaderElection.isLeader()

const isFinalizer = async (): Promise<boolean> => {
  if (ANALYTICS_DB_ENGINE === 'duckdb') {
    // The data is in the leader's local file: only the leader can move it
    return StoreLeaderElection.isLeader()
  }

  // Any replica can: the lock only spares the others the query
  return redis.lockKey(
    REDIS_DEBUG_SESSION_FINALIZE_TICK_LOCK,
    Math.max(1, DEBUG_SESSION_FINALIZE_INTERVAL_SECONDS - 1),
  )
}

// Sessions with no deadline: created before the field existed, or by a replica of the previous
// version during a rollout. Only those past the maximum duration, so that none is cut short.
const adoptUnscheduledDebugSessions = async (): Promise<void> => {
  const now = Date.now()

  if (now - lastAdoptionAt < ADOPT_INTERVAL_MS) {
    return
  }

  const lookBackMs = lastAdoptionAt ? DAY_MS : 7 * DAY_MS
  lastAdoptionAt = now

  const adopted = await DebugSessionModel.adoptUnscheduledForFinalization(
    new Date(now - lookBackMs),
    new Date(now - DEBUG_SESSION_MAX_DURATION_SECONDS * 1000),
  )

  if (adopted) {
    logger.info({ adopted }, '[DEBUG-SESSION-WORKER] Scheduled debug sessions that had no finalization time')
  }
}

const finalizeDebugSession = async (
  { _id, shortId, finalizeAttempts, finishedS3Transfer }: IFinalizableDebugSession,
): Promise<void> => {
  const debugSessionId = _id.toString()

  try {
    // Its data went to S3 by another way (the copy made at shutdown): moving it again would
    // list it twice
    if (finishedS3Transfer) {
      await DebugSessionModel.finishFinalization(debugSessionId)
      return
    }

    if (finalizeAttempts > DEBUG_SESSION_FINALIZE_MAX_ATTEMPTS) {
      await DebugSessionModel.finishFinalization(debugSessionId, { giveUp: true })
      logger.error(
        { debugSessionId, debugSessionShortId: shortId, attempts: finalizeAttempts - 1 },
        '[DEBUG-SESSION-WORKER] Gave up moving debug session data to S3',
      )
      return
    }

    logger.info({ debugSessionShortId: shortId, debugSessionId }, '[DEBUG-SESSION-WORKER] Stopping debug session')

    await DebugSessionService.stopDebugSessionById(debugSessionId, undefined, true)
    await moveDebugSessionDataFromChToS3(debugSessionId)

    if (!await DebugSessionModel.finishFinalization(debugSessionId)) {
      logger.warn(
        { debugSessionId, debugSessionShortId: shortId, attempt: finalizeAttempts },
        '[DEBUG-SESSION-WORKER] Debug session data not moved to S3, will retry',
      )
    }
  } catch (error) {
    logger.error(
      { err: error, debugSessionId, debugSessionShortId: shortId, attempt: finalizeAttempts },
      '[DEBUG-SESSION-WORKER] Failed to finalize debug session, will retry',
    )
  }
}

// Resolves with the number of sessions taken
export const finalizeDueDebugSessions = async (): Promise<number> => {
  if (finalizeTick) {
    return 0
  }

  finalizeTick = runFinalizeTick()

  try {
    return await finalizeTick
  } finally {
    finalizeTick = undefined
  }
}

const runFinalizeTick = async (): Promise<number> => {
  let taken = 0

  try {
    if (!await isFinalizer()) {
      return 0
    }

    await adoptUnscheduledDebugSessions()

    const running = new Set<Promise<void>>()

    while (taken < MAX_FINALIZED_PER_TICK && !finalizeStopping && holdsSessionData()) {
      const debugSession = await DebugSessionModel.claimDueForFinalization(
        new Date(Date.now() + DEBUG_SESSION_FINALIZE_LEASE_SECONDS * 1000),
      )

      if (!debugSession) {
        break
      }

      taken += 1

      const finalization: Promise<void> = finalizeDebugSession(debugSession)
        .finally(() => running.delete(finalization))
      running.add(finalization)

      if (running.size >= DEBUG_SESSION_FINALIZE_CONCURRENCY) {
        await Promise.race(running)
      }
    }

    await Promise.all(running)
  } catch (error) {
    logger.error({ err: error }, '[DEBUG-SESSION-WORKER] Failed to finalize due debug sessions')
  }

  return taken
}

let finalizeTimer: NodeJS.Timeout | undefined

export const startFinalizingDebugSessions = (): void => {
  if (finalizeTimer) {
    return
  }

  finalizeStopping = false

  finalizeTimer = setInterval(
    () => void finalizeDueDebugSessions(),
    DEBUG_SESSION_FINALIZE_INTERVAL_SECONDS * 1000,
  )
  finalizeTimer.unref()
}

// Resolves once no session is being finalized, so that the shutdown copy that follows does not
// move a session this is moving. Not for longer than the timeout: a session listed twice is
// better than the shutdown copy not running.
export const stopFinalizingDebugSessions = async (
  timeoutMs = DEBUG_SESSION_FINALIZE_STOP_TIMEOUT_MS,
): Promise<void> => {
  clearInterval(finalizeTimer)
  finalizeTimer = undefined
  finalizeStopping = true

  if (!finalizeTick) {
    return
  }

  let timer: NodeJS.Timeout | undefined

  await Promise.race([
    finalizeTick.catch(() => undefined),
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) }),
  ])
  clearTimeout(timer)
}

// DuckDB's local file is the only copy of a not-yet-transferred session's data - unlike
// ClickHouse (a shared external store), a redeploy/scale-down of this replica would
// otherwise lose it. Called from the exit handler while this replica still holds
// leadership (or is running single-replica), before the store connection is torn down.
// Reuses moveDebugSessionDataFromChToS3/moveContinuousDebugSessionDataFromChToS3
// unchanged as a mid-flight checkpoint - they only mark finishedS3Transfer once the
// session has actually stopped, so a still-active session gets a safety copy in S3
// without being treated as done; the real, final move still happens normally later.
export const checkpointActiveDebugSessionsToS3 = async (): Promise<void> => {
  if (
    ANALYTICS_DB_ENGINE !== 'duckdb'
    || !(StoreLeaderElection.isLeader() || StoreLeaderElection.getState() === 'idle')
  ) {
    return
  }

  logger.info('[DEBUG-SESSION-WORKER] Checkpointing not-yet-transferred debug session data to S3 before shutdown')

  const deadline = Date.now() + SHUTDOWN_S3_CHECKPOINT_TIMEOUT_MS
  let total = 0
  let failed = 0

  // A single sequential reader pulls sessions off the cursor - Mongoose/Node stream
  // cursors aren't safe to read from multiple concurrent `for await` loops at once
  // (verified: doing so redelivered the same document to more than one loop instead
  // of splitting the stream). Bounded concurrency instead comes from capping how many
  // moveDebugSessionDataFromChToS3 calls run at once, the same number
  // the finalizer runs at once - avoids overwhelming DuckDB/S3 while still
  // making real progress within the shutdown window.
  const inFlight = new Set<Promise<void>>()

  for await (const debugSession of DebugSessionModel.getNotTransferredDebugSessionsCursor()) {
    if (Date.now() >= deadline) {
      break
    }

    total += 1

    const task = (async () => {
      try {
        if (debugSession.continuousDebugSession) {
          await ContinuousDebugSessionService.moveContinuousDebugSessionDataFromChToS3(
            debugSession._id.toString(),
          )
        } else {
          await DebugSessionService.moveDebugSessionDataFromChToS3(
            debugSession._id.toString(),
          )
        }
      } catch (error) {
        failed += 1
        logger.error(error, {
          debugSessionId: debugSession._id.toString(),
        }, '[DEBUG-SESSION-WORKER] Failed to checkpoint debug session data to S3')
      }
    })()

    inFlight.add(task)
    task.finally(() => inFlight.delete(task))

    if (inFlight.size >= SHUTDOWN_S3_CHECKPOINT_CONCURRENCY) {
      await Promise.race(inFlight)
    }
  }

  await Promise.all(inFlight)

  logger.info({ total, failed }, '[DEBUG-SESSION-WORKER] Finished checkpointing debug session data to S3')
}
