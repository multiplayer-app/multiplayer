import redis, { type StreamConsumer, type StreamGroupStats } from '@multiplayer/redis'
import { metrics } from '@multiplayer/apm'
import {
  EntityType,
} from '@multiplayer/types'
import {
  REDIS_EVENT_STREAM_GROUP,
  REDIS_EVENT_STREAM_KEY,
} from './config'
import { eventListener } from './worker'
import { InternalCollaborationService } from './services'

const STATS_MAX_AGE_MS = 1000

let consumer: StreamConsumer | undefined
let stats: { at: number, value: Promise<StreamGroupStats | undefined> } | undefined

// Undefined when Redis or the stream cannot be read. The two gauges of one collection share
// a read.
export const getStats = (): Promise<StreamGroupStats | undefined> => {
  if (!stats || Date.now() - stats.at > STATS_MAX_AGE_MS) {
    stats = {
      at: Date.now(),
      value: redis.getStreamGroupStats(REDIS_EVENT_STREAM_KEY, REDIS_EVENT_STREAM_GROUP)
        .catch(() => undefined),
    }
  }

  return stats.value
}

metrics.createObservableGauge(
  'event_stream_pending',
  async () => (await getStats())?.pending,
  { description: 'Events this service has taken from the event stream and not finished' },
)
metrics.createObservableGauge(
  'event_stream_lag',
  async () => (await getStats())?.lag,
  { description: 'Events this service has not taken from the event stream yet (Redis 7.0 and later)' },
)

export const start = () => {
  consumer = redis.consumeStream<{ type: string, variables: unknown }>({
    key: REDIS_EVENT_STREAM_KEY,
    group: REDIS_EVENT_STREAM_GROUP,
    concurrency: 3,
    handler: eventListener,
  })
}

export const stop = async () => {
  await consumer?.stop()
  consumer = undefined
}

export const shareEntityUpdate = async (params: {
  workspaceId: string,
  projectId: string,
  entityId: string,
  update: Uint8Array,
  branchId: string,
  entityType: EntityType,
  workspaceUserId?: string,
}): Promise<void> => {
  const collaborationService = new InternalCollaborationService()
  await collaborationService.updateEntityState({
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    branchId: params.branchId,
    entityId: params.entityId,
    state: Object.values(params.update),
    workspaceUserId: params.workspaceUserId as string,
    entityType: params.entityType,
  })
}
