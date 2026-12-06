import { client } from '@multiplayer/redis'
import { ICachedFlow } from '../types'
import {
  REDIS_OTEL_FLOW_DATA_CACHE_PREFIX,
  FLOW_QUIET_PERIOD_MS,
} from '../config'

// The spans of a trace arrive in several batches, on any replica. Each batch is appended to the
// trace's list, and the list is taken, whole and once, when no batch has arrived for the quiet
// period. The list's own time to live is the clock: an append sets it to quiet period +
// retention, so the trace is quiet once what is left of it is the retention or less. Nothing
// here relies on Redis key-expired events.

// How long a quiet trace waits to be taken before Redis drops it
const RETENTION_MS = 2 * FLOW_QUIET_PERIOD_MS

// In place of a trace's batches: the trace needs no flow (its endpoint has one), and batches
// that still arrive are not kept. No batch is this string: a batch is a JSON object.
const SKIPPED = 'skipped'

const APPEND = `
if redis.call('LINDEX', KEYS[1], 0) == ARGV[3] then
  return 0
end
redis.call('RPUSH', KEYS[1], ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`

// Reads and removes the list if the trace is quiet, in one step: a batch appended meanwhile
// is in what is taken or starts a new list, never lost between the two.
// Returns the batches, or for how long the trace is not quiet yet.
const TAKE_IF_QUIET = `
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 or redis.call('LINDEX', KEYS[1], 0) == ARGV[2] then
  return {}
end
local wait = ttl - tonumber(ARGV[1])
if wait > 0 then
  return wait
end
local batches = redis.call('LRANGE', KEYS[1], 0, -1)
redis.call('DEL', KEYS[1])
return batches
`

// Not the key replicas of the previous version keep a string under
const getKey = (workspaceId: string, projectId: string, traceId: string): string =>
  `${REDIS_OTEL_FLOW_DATA_CACHE_PREFIX}batches:${workspaceId}:${projectId}:${traceId}`

// False when the trace is skipped: the batch is not kept
export const append = async (
  workspaceId: string,
  projectId: string,
  traceId: string,
  batch: ICachedFlow,
): Promise<boolean> => {
  const appended = await client.eval(APPEND, {
    keys: [getKey(workspaceId, projectId, traceId)],
    arguments: [JSON.stringify(batch), String(FLOW_QUIET_PERIOD_MS + RETENTION_MS), SKIPPED],
  })

  return appended === 1
}

// Drops the batches of the trace, those that arrived and those that will
export const skip = async (
  workspaceId: string,
  projectId: string,
  traceId: string,
): Promise<void> => {
  const key = getKey(workspaceId, projectId, traceId)

  await client.multi()
    .del(key)
    .rPush(key, SKIPPED)
    .pExpire(key, FLOW_QUIET_PERIOD_MS + RETENTION_MS)
    .exec()
}

// `batches` in the order they arrived (none when another replica took them, or the trace is
// skipped), or `waitMs`
// when a batch arrived less than the quiet period ago
export const takeIfQuiet = async (
  workspaceId: string,
  projectId: string,
  traceId: string,
): Promise<{ batches: ICachedFlow[], waitMs?: undefined } | { waitMs: number, batches?: undefined }> => {
  const taken = await client.eval(TAKE_IF_QUIET, {
    keys: [getKey(workspaceId, projectId, traceId)],
    arguments: [String(RETENTION_MS), SKIPPED],
  }) as number | string[]

  if (typeof taken === 'number') {
    return { waitMs: taken }
  }

  return { batches: taken.map(batch => JSON.parse(batch) as ICachedFlow) }
}
