import { RadarDetectionModel } from '@multiplayer/models'
import logger from '@multiplayer/logger'
import redis from '@multiplayer/redis'
import {
  type IRadarDetection,
  RadarDetectionType,
} from '@multiplayer/types'
import * as ProjectBranchService from './project-branch.service'
import * as ApplyDetection from '../util/apply-detection'
import {
  REDIS_RADAR_DETECTION_APPLY_LOCK_PREFIX,
  RADAR_DETECTION_APPLY_LOCK_SECONDS,
} from '../config'

// Adds the components and environments radar sees in traffic to the project's catalog.
//
// What is pending is whatever the detections collection says is observed and not documented,
// so nothing is queued and nothing waits on a timer: storing such a detection runs a pass, and
// a pass adds everything that is pending for the project. A missed run (restart, failure) is
// made up by the next one, which the detection's next storing triggers.

const AUTO_APPLIED_TYPES: string[] = [RadarDetectionType.ENVIRONMENT, RadarDetectionType.SERVICE]
const MAX_DETECTIONS_PER_PASS = 100
// A pass ends well before its lock does, so that two replicas never add the same entity
const PASS_BUDGET_MS = (RADAR_DETECTION_APPLY_LOCK_SECONDS - 30) * 1000
const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000

export interface IApplyResult {
  applied: number
  failed: number
}

// A detection that can't be added (the API is down, its name is not a valid key) is tried again
// after 1, 2, 4... minutes, up to every 6 hours
const getRetryAt = (attempts: number): Date => new Date(
  Date.now() + Math.min(MAX_RETRY_DELAY_MS, 60 * 1000 * 2 ** Math.min(attempts, 16)),
)

export const applyPendingDetections = async (
  workspaceId: string,
  projectId: string,
): Promise<IApplyResult | undefined> => {
  const lockKey = `${REDIS_RADAR_DETECTION_APPLY_LOCK_PREFIX}${projectId}`

  // The API checks that an entity's key is free before it inserts, with no unique index behind
  // it: two replicas adding the same component at once would both pass the check
  if (!await redis.lockKey(lockKey, RADAR_DETECTION_APPLY_LOCK_SECONDS)) {
    return undefined
  }

  const result: IApplyResult = { applied: 0, failed: 0 }
  const startedAt = Date.now()

  try {
    const projectBranchId = await ProjectBranchService.getDefaultProjectBranchIdByProjectId(projectId)

    if (!projectBranchId) {
      return result
    }

    const detections = await RadarDetectionModel.findNotDocumented(
      { workspaceId, projectId, types: AUTO_APPLIED_TYPES },
      MAX_DETECTIONS_PER_PASS,
    )

    for (const detection of detections) {
      if (Date.now() - startedAt > PASS_BUDGET_MS) {
        break
      }

      try {
        await ApplyDetection.applyDetection(
          detection as unknown as IRadarDetection,
          projectBranchId,
          workspaceId,
          projectId,
        )

        // Its entity is in the catalog under another name than the detected one (the key is
        // a slug of it): adding it again would change nothing, now or on the next pass
        if (await RadarDetectionModel.hasNotDocumented([detection.id])) {
          throw new Error('Detection is still not documented by the catalog entity')
        }

        result.applied += 1
      } catch (error) {
        result.failed += 1
        const retryAt = getRetryAt(detection.applyAttempts || 0)
        await RadarDetectionModel.postponeApply(detection.id, retryAt)
        logger.error(
          { err: error, detectionId: detection.id, workspaceId, projectId, retryAt },
          '[APPLY-DETECTION] Failed to add detection to the catalog',
        )
      }
    }

    if (result.applied || result.failed) {
      logger.info({ workspaceId, projectId, ...result }, '[APPLY-DETECTION] Added detections to the catalog')
    }

    return result
  } finally {
    // Past its expiry the lock may be another replica's by now
    if (Date.now() - startedAt < RADAR_DETECTION_APPLY_LOCK_SECONDS * 1000) {
      await redis.del(lockKey)
    }
  }
}

// One pass per project at a time in this process; a request made meanwhile runs one more after it
const passes = new Map<string, { again: boolean, done: Promise<void> }>()

export const requestApply = (workspaceId: string, projectId: string): Promise<void> => {
  const running = passes.get(projectId)

  if (running) {
    running.again = true
    return running.done
  }

  const pass = { again: false, done: Promise.resolve() }

  pass.done = (async () => {
    try {
      do {
        pass.again = false
        await applyPendingDetections(workspaceId, projectId)
      } while (pass.again)
    } catch (error) {
      logger.error({ err: error, workspaceId, projectId }, '[APPLY-DETECTION] Failed to add detections to the catalog')
    } finally {
      passes.delete(projectId)
    }
  })()
  passes.set(projectId, pass)

  return pass.done
}

// Called with the detections a trace has just stored. Never rejects: it runs beside the trace's
// own processing.
export const applyIfNotDocumented = async (
  workspaceId: string,
  projectId: string,
  detections: Pick<IRadarDetection, 'id' | 'type'>[],
): Promise<void> => {
  try {
    const ids = detections
      .filter(({ type }) => AUTO_APPLIED_TYPES.includes(type))
      .map(({ id }) => id)

    if (ids.length && await RadarDetectionModel.hasNotDocumented(ids)) {
      await requestApply(workspaceId, projectId)
    }
  } catch (error) {
    logger.error({ err: error, workspaceId, projectId }, '[APPLY-DETECTION] Failed to check detections against the catalog')
  }
}
