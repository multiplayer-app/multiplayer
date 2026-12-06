import redis, { client as redisClient } from '@multiplayer/redis'
import logger from '@multiplayer/logger'
import { IssueModel } from '@multiplayer/models'
import type { IIssue, IIssueRootCause, OtelSpanCh } from '@multiplayer/types'
import { ESpanKind } from '../types'

// Services of one trace export their spans independently, seconds apart (batching exporters and
// collectors flush every few seconds). Kept short: every trace with an error has an entry.
const TRACE_ERRORS_TTL_SECONDS = 2 * 60
const MAX_ERRORS_PER_TRACE = 200
const TRACE_ERRORS_KEY_PREFIX = 'issue-trace-errors'
const ROOT_CAUSE_REFRESH_KEY_PREFIX = 'issue-root-cause-refresh'

// A link seen again refreshes its linkedAt at most this often: links expire (see
// ISSUE_ROOT_CAUSE_MAX_AGE_MS) only when no trace shows them any more
export const ROOT_CAUSE_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * The issues of a component that are not linked to a root cause, or whose link was last refreshed
 * before `refreshBefore`: what a new link may be written over
 */
export const getLinkableFilter = (refreshBefore: Date = new Date(Date.now() - ROOT_CAUSE_REFRESH_INTERVAL_MS)) => ({
  $or: [
    { 'rootCause.componentHash': { $exists: false } },
    { 'rootCause.linkedAt': { $exists: false } },
    { 'rootCause.linkedAt': { $lt: refreshBefore } },
  ],
})

/** An error of a trace, as needed to tell where it was raised and where it only propagated */
export interface TraceErrorEntry {
  spanId: string
  parentSpanId?: string
  kind: number
  startMs: number
  endMs: number
  serviceName: string
  title: string
  type?: string
  titleHash: string
  componentHash: string
}

export const toTraceErrorEntry = (span: OtelSpanCh, issue: IIssue): TraceErrorEntry => {
  const startMs = new Date(span.Timestamp).getTime()

  return {
    spanId: span.SpanId as string,
    ...span.ParentSpanId ? { parentSpanId: span.ParentSpanId as string } : {},
    kind: Number(span.SpanKind),
    startMs,
    endMs: startMs + (Number(span.Duration) || 0),
    serviceName: issue.service.serviceName,
    title: issue.title,
    ...issue.metadata?.type ? { type: issue.metadata.type } : {},
    titleHash: issue.titleHash,
    componentHash: issue.componentHash,
  }
}

/**
 * The root cause of each error of a trace that only propagated another one: spanId -> the error
 * it surfaced from. Both signals are ancestry in the call tree (parent span ids), never timing:
 * two calls that ran in parallel and failed alike are siblings, not cause and effect.
 *  1. A CLIENT error whose request was answered by a SERVER error (the server span's parent is the
 *     client span): the server's error is the cause.
 *  2. The same (normalized) message raised by a span and again by one of its descendants: the
 *     deepest descendant is where it was raised, the ancestors are callers rethrowing it.
 * The collector forwards error spans only, so ancestry is followed through error spans: a chain
 * broken by a span that did not fail is not linked. A missing link only shows an issue twice; a
 * wrong one hides an issue. An issue is never linked to itself (retries of one failing call share
 * an issue).
 */
export const findRootCauses = (entries: TraceErrorEntry[]): Map<string, TraceErrorEntry> => {
  const bySpanId = new Map(entries.map(entry => [entry.spanId, entry]))
  const causeOf = new Map<string, string>()

  for (const entry of entries) {
    if (entry.kind !== ESpanKind.SPAN_KIND_SERVER || !entry.parentSpanId) continue

    const caller = bySpanId.get(entry.parentSpanId)
    if (caller?.kind === ESpanKind.SPAN_KIND_CLIENT && caller.componentHash !== entry.componentHash) {
      causeOf.set(caller.spanId, entry.spanId)
    }
  }

  // For each error, its same-message ancestors: the deepest descendant of an ancestor wins
  const deepestDescendant = new Map<string, { spanId: string, depth: number }>()
  for (const entry of entries) {
    if (!entry.title) continue

    const seen = new Set([entry.spanId])
    let depth = 0
    let ancestor = entry.parentSpanId ? bySpanId.get(entry.parentSpanId) : undefined

    while (ancestor && !seen.has(ancestor.spanId)) {
      seen.add(ancestor.spanId)
      depth++

      if (ancestor.title === entry.title && ancestor.componentHash !== entry.componentHash) {
        const current = deepestDescendant.get(ancestor.spanId)
        if (!current || depth > current.depth) {
          deepestDescendant.set(ancestor.spanId, { spanId: entry.spanId, depth })
        }
      }

      ancestor = ancestor.parentSpanId ? bySpanId.get(ancestor.parentSpanId) : undefined
    }
  }
  for (const [spanId, { spanId: causeSpanId }] of deepestDescendant) {
    if (!causeOf.has(spanId)) {
      causeOf.set(spanId, causeSpanId)
    }
  }

  const roots = new Map<string, TraceErrorEntry>()
  for (const entry of entries) {
    let current = entry.spanId
    const seen = new Set([current])

    while (causeOf.has(current)) {
      const next = causeOf.get(current) as string
      if (seen.has(next)) break
      seen.add(next)
      current = next
    }

    const root = bySpanId.get(current)
    if (root && current !== entry.spanId && root.componentHash !== entry.componentHash) {
      roots.set(entry.spanId, root)
    }
  }

  return roots
}

export const toRootCause = (entry: TraceErrorEntry): IIssueRootCause => ({
  componentHash: entry.componentHash,
  titleHash: entry.titleHash,
  title: entry.title,
  ...entry.type ? { type: entry.type } : {},
  serviceName: entry.serviceName,
  linkedAt: new Date(),
})

const traceKey = (workspaceId: string, projectId: string, traceId: string) =>
  `${TRACE_ERRORS_KEY_PREFIX}:${workspaceId}:${projectId}:${traceId}`

// Appends this request's entries and reads back every entry of the trace in one atomic step:
// requests of one trace processed at the same moment (other services, other replicas) never
// overwrite each other, and the later of two always sees the earlier.
const APPEND_AND_READ_SCRIPT = `
if redis.call('HLEN', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('HSET', KEYS[1], unpack(ARGV, 3))
end
redis.call('EXPIRE', KEYS[1], ARGV[2])
return redis.call('HGETALL', KEYS[1])
`

const appendAndRead = async (key: string, entries: TraceErrorEntry[]): Promise<TraceErrorEntry[]> => {
  const fields = entries.slice(0, MAX_ERRORS_PER_TRACE)
    .flatMap(entry => [entry.spanId, JSON.stringify(entry)])
  const reply = await redisClient.eval(APPEND_AND_READ_SCRIPT, {
    keys: [key],
    arguments: [String(MAX_ERRORS_PER_TRACE), String(TRACE_ERRORS_TTL_SECONDS), ...fields],
  }) as string[]

  const all: TraceErrorEntry[] = []
  for (let i = 1; i < reply.length; i += 2) {
    try {
      all.push(JSON.parse(reply[i]))
    } catch {
      // An unreadable entry only loses a link
    }
  }

  return all
}

/**
 * Stores a link found on an occurrence that was not stored itself (throttled): at most once per
 * issue and refresh interval, and only over a missing or stale link.
 */
export const persistRootCause = async (
  workspaceId: string,
  projectId: string,
  componentHash: string,
  rootCause: IIssueRootCause,
): Promise<void> => {
  try {
    const refreshKey = `${ROOT_CAUSE_REFRESH_KEY_PREFIX}:${workspaceId}:${projectId}:${componentHash}`
    if (!await redis.lockKey(refreshKey, Math.floor(ROOT_CAUSE_REFRESH_INTERVAL_MS / 1000))) {
      return
    }

    await IssueModel.updateMany(
      { workspace: workspaceId, project: projectId, componentHash, ...getLinkableFilter() } as any,
      { $set: { rootCause } },
    )
  } catch (error) {
    logger.error({ err: error, componentHash }, '[ISSUE-ROOT-CAUSE] Failed to store root cause')
  }
}

/**
 * Links the issues of one trace request's errors to their root causes, including the errors of
 * the same trace that earlier requests (other services) reported. Returns the root cause of each
 * error of this request that only propagated another one. Earlier issues that turn out to be
 * symptoms of this request's errors are linked in Mongo, so a link never depends on which
 * service's spans arrived first.
 */
export const linkTraceErrors = async (
  workspaceId: string,
  projectId: string,
  traceId: string,
  current: TraceErrorEntry[],
): Promise<Map<string, IIssueRootCause>> => {
  const linked = new Map<string, IIssueRootCause>()

  if (!current.length || !traceId) {
    return linked
  }

  try {
    const currentIds = new Set(current.map(entry => entry.spanId))
    const stored = await appendAndRead(traceKey(workspaceId, projectId, traceId), current)
    // The trace may be full: this request's entries take part in any case
    const all = [...stored.filter(entry => !currentIds.has(entry.spanId)), ...current]

    const roots = findRootCauses(all)
    const earlierSymptoms: [TraceErrorEntry, TraceErrorEntry][] = []
    const allBySpanId = new Map(all.map(entry => [entry.spanId, entry]))

    for (const [spanId, root] of roots) {
      if (currentIds.has(spanId)) {
        linked.set(spanId, toRootCause(root))
      } else if (currentIds.has(root.spanId)) {
        earlierSymptoms.push([allBySpanId.get(spanId) as TraceErrorEntry, root])
      }
    }

    await Promise.all(earlierSymptoms.map(([symptom, root]) => IssueModel.updateMany(
      {
        workspace: workspaceId,
        project: projectId,
        componentHash: symptom.componentHash,
        ...getLinkableFilter(),
      } as any,
      { $set: { rootCause: toRootCause(root) } },
    )))
  } catch (error) {
    // Links are an aid: never lose an issue over them
    logger.error({ err: error, traceId }, '[ISSUE-ROOT-CAUSE] Failed to link trace errors')
  }

  return linked
}
