import { randomBytes } from 'crypto'
import mongo from '@multiplayer/mongo'
import redis from '@multiplayer/redis'
import { IssueModel, IssueEndUserModel, DebugSessionModel } from '@multiplayer/models'
import {
  AlertRuleConditionType,
  DebugSessionCreationReasonType,
  IssueGroupBy,
  IssueIgnoreRuleField,
  IssueIgnoreRuleMatch,
  IssueSeverityLevel,
  type IIssue,
} from '@multiplayer/types'
import { SessionType } from '@multiplayer-app/session-recorder-node'
import * as IssueService from '../src/services/issue.service'
import * as IssueUpdateService from '../src/services/issue-update.service'
import * as AlertService from '../src/services/alert.service'
import * as DebugSessionService from '../src/services/debug-session.service'
import * as IntegrationService from '../src/services/integration.service'
import * as ProjectService from '../src/services/project.service'
import * as AgentService from '../src/services/agent.service'
import * as MetricsService from '../src/services/metrics.service'
import * as ReleaseService from '../src/services/release.service'
import * as websocket from '../src/websocket'
import { getIssueFromSpan } from '../src/libs/otlp.lib'
import * as FingerprintV1 from '../src/libs/issue-fingerprint.v1'
import { getFingerprintV1 } from '../src/libs/issue-fingerprint.v1'
import { MAX_BULK_TRANSITION_ALERTS } from '../src/services/issue-update.service'
import { IssueOccurrenceThrottleCache } from '../src/cache'
import listGroupedIssues from '../src/routes/issues/list-grouped'
import {
  buildErrorSpan,
  buildErrorTraceRequest,
  ErrorSpanFixture,
  FIXTURES,
  FIXTURE_PROJECT_ID as PROJECT_ID,
  FIXTURE_WORKSPACE_ID as WORKSPACE_ID,
} from './helper/error-spans'

// The error -> issue pipeline against real Mongo and Redis, with the session creation unmocked.
// Stubbed: the websocket fan-out, analytics writes (asserted as calls), alert delivery (asserted
// as payloads), integration bookkeeping and the agent.

// Plain trace ids: no Multiplayer session prefix
const newTraceId = () => `f0${randomBytes(15).toString('hex')}`
let releaseCounter = 0
// Every run gets its own release: occurrences of a known issue in a new release are not throttled
const newRelease = () => `test-${Date.now()}-${releaseCounter++}`

let issueSettings: Record<string, unknown> = {}

const run = async (fixtures: ErrorSpanFixture[], options: { traceId?: string, release?: string } = {}) => {
  const traceId = options.traceId || newTraceId()
  const release = options.release || newRelease()
  const request = buildErrorTraceRequest(fixtures.map(fixture => ({ ...fixture, release, traceId })))
  const { spanIssueMap } = await IssueService.handleIssueInTraceRequest(request, false)
  return { spanIssueMap: spanIssueMap as Record<string, IIssue>, traceId, release }
}

const alertPayloads = () => (AlertService.sendAlert as jest.Mock).mock.calls.map(([, , payload]) => payload)
const occurrenceAlert = (componentHash: string) => alertPayloads()
  .find(payload => !payload.conditionType && payload.issue?.componentHash === componentHash)

const eventually = async (assertion: () => Promise<void> | void, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await assertion()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}

const cleanUp = () => Promise.all([
  IssueModel.deleteMany({ workspace: WORKSPACE_ID } as any),
  IssueEndUserModel.deleteMany({ workspace: WORKSPACE_ID } as any),
  DebugSessionModel.deleteMany({ workspace: WORKSPACE_ID } as any),
])

beforeAll(async () => {
  await mongo.connect()
  await redis.connect()
  await cleanUp()
  // New-issue claims, throttles and trace error indexes of earlier runs: all keyed by workspace
  await redis.deleteByPattern(`*${WORKSPACE_ID}*`)
})

beforeEach(() => {
  issueSettings = {}
  Object.assign(websocket, {
    debugSessionNamespaceHandler: { emitMessageToRoom: jest.fn() },
    debugSessionAgentNamespaceHandler: { emitMessageToRoom: jest.fn() },
  })
  jest.spyOn(IntegrationService, 'getIntegrationById').mockResolvedValue({ otel: { autoCreateIssues: true } } as any)
  jest.spyOn(ProjectService, 'getProject').mockImplementation(async () => ({ settings: { issue: issueSettings } }) as any)
  jest.spyOn(IntegrationService, 'upsertOtelIntegrationStatus').mockResolvedValue(undefined as any)
  jest.spyOn(DebugSessionService, 'createDebugSessionSpans').mockResolvedValue(undefined as any)
  jest.spyOn(MetricsService, 'createIssueRateMetric').mockResolvedValue(undefined as any)
  jest.spyOn(MetricsService, 'createSessionRecordingWithErrorRateMetric').mockResolvedValue(undefined as any)
  jest.spyOn(AlertService, 'sendAlert').mockResolvedValue(undefined as any)
  jest.spyOn(AgentService, 'shouldAutoResolveIssue').mockResolvedValue(false)
  jest.spyOn(ReleaseService, 'upsertRelease').mockResolvedValue(undefined as any)
})

afterEach(() => {
  jest.restoreAllMocks()
})

afterAll(async () => {
  await cleanUp()
  await mongo.disconnect()
  await redis.disconnect()
})

describe('Error of a plain trace', () => {
  it('becomes an issue with a session of its own', async () => {
    const { spanIssueMap } = await run([FIXTURES.serverException500])
    const issue = spanIssueMap[FIXTURES.serverException500.spanId]

    expect(issue?.componentHash).toBeDefined()
    const session = await DebugSessionModel.findOne({
      workspace: WORKSPACE_ID,
      'issues.issueComponentHash': issue.componentHash,
    } as any).lean()
    expect(session).toMatchObject({
      sessionType: SessionType.MANUAL,
      creationReason: DebugSessionCreationReasonType.ISSUE,
    })
    expect(MetricsService.createIssueRateMetric).toHaveBeenCalledWith(
      expect.objectContaining({ componentHash: issue.componentHash }),
      expect.objectContaining({ debugSessionId: session?._id }),
    )
  })

  it('is guessed a severity until someone triages it', async () => {
    const issue = await IssueModel.findOne({ workspace: WORKSPACE_ID, title: /accountId/ } as any).lean()

    expect(issue).toMatchObject({ severity: IssueSeverityLevel.HIGH, autoSeverity: true })
    expect(issue?.metadata?.httpStatusCode).toBe(500)
  })

  it('is counted and alerted when its session cannot be created', async () => {
    jest.spyOn(DebugSessionService, 'createDebugSessionForIssue').mockRejectedValue(new Error('session store down'))

    const { spanIssueMap } = await run([FIXTURES.webChunkA])
    const issue = spanIssueMap[FIXTURES.webChunkA.spanId]

    expect(await IssueModel.exists({ hash: issue.hash } as any)).toBeTruthy()
    expect(MetricsService.createIssueRateMetric).toHaveBeenCalledTimes(1)
    expect(occurrenceAlert(issue.componentHash)).toBeDefined()
  })
})

describe('New issue alerts', () => {
  let componentHash: string

  it('announce the first occurrence of an issue', async () => {
    const { spanIssueMap } = await run([FIXTURES.statusOnlyInternal])
    componentHash = spanIssueMap[FIXTURES.statusOnlyInternal.spanId].componentHash

    expect(occurrenceAlert(componentHash)?.isNewIssue).toBe(true)
  })

  it('do not announce it again in another release or environment', async () => {
    await run([FIXTURES.statusOnlyInternal])
    await run([{ ...FIXTURES.statusOnlyInternal, environment: 'staging' }])

    expect(await IssueModel.countDocuments({ workspace: WORKSPACE_ID, componentHash } as any)).toBe(3)
    expect(alertPayloads().filter(payload => payload.isNewIssue)).toEqual([])
  })

  it('tell rules scoped to an environment when the issue is new there', async () => {
    const [otherRelease, otherEnvironment] = alertPayloads()
    expect(otherRelease).toBeUndefined()

    await run([FIXTURES.statusOnlyInternal])
    await run([{ ...FIXTURES.statusOnlyInternal, environment: 'qa' }])
    await run([{ ...FIXTURES.statusOnlyInternal, environment: 'qa' }])

    const [sameEnvironment, newEnvironment, newEnvironmentAgain] = alertPayloads()
      .filter(payload => !payload.conditionType && payload.issue?.componentHash === componentHash)
    expect(otherEnvironment).toBeUndefined()
    expect(sameEnvironment.isNewInEnvironment).toBe(false)
    expect(newEnvironment.isNewInEnvironment).toBe(true)
    expect(newEnvironmentAgain.isNewInEnvironment).toBe(false)
  })
})

describe('Errors that are not issues', () => {
  it('are dropped before anything is stored: client errors and known noise by default', async () => {
    const { spanIssueMap } = await run([FIXTURES.serverValidation400, FIXTURES.dnsNoDot])

    expect(spanIssueMap).toEqual({})
    expect(await IssueModel.exists({ workspace: WORKSPACE_ID, title: /clientId|ENOTFOUND/ } as any)).toBeNull()
  })

  it('include what the project\'s ignore rules match', async () => {
    issueSettings = {
      ignoreRules: [{ field: IssueIgnoreRuleField.TYPE, match: IssueIgnoreRuleMatch.EQUALS, value: 'TypeError' }],
    }

    expect((await run([FIXTURES.serverException500])).spanIssueMap).toEqual({})
  })

  it('are issues again when the project turns the defaults off', async () => {
    issueSettings = { ignoreClientErrors: false }

    const { spanIssueMap } = await run([FIXTURES.serverValidation400])

    expect(spanIssueMap[FIXTURES.serverValidation400.spanId]).toBeDefined()
  })
})

describe('Issues stored by fingerprint v1', () => {
  it('move to the v2 keys with their state and references, and regress like any resolved issue', async () => {
    const traceId = newTraceId()
    const release = newRelease()
    const fixture = { ...FIXTURES.mongoDupKeyA, traceId, release }
    const span = buildErrorSpan(fixture)
    const current = getIssueFromSpan(span) as IIssue
    const legacy = getFingerprintV1(span) as NonNullable<ReturnType<typeof getFingerprintV1>>
    const { fingerprintVersion: _version, autoSeverity: _auto, ...stored } = current as any
    const legacyKeys = { hash: legacy.hash, componentHash: legacy.componentHash, titleHash: legacy.titleHash, title: legacy.title }

    // What v1 stored: this release's document, another environment's, and a session referring to it
    await IssueModel.create({ ...stored, ...legacyKeys, resolved: true, severity: IssueSeverityLevel.LOW, lastSeen: new Date() })
    await IssueModel.create({
      ...stored,
      ...legacyKeys,
      hash: 'v1-staging-document',
      service: { ...stored.service, environment: 'staging' },
      resolved: true,
      severity: IssueSeverityLevel.LOW,
      lastSeen: new Date(Date.now() - 60_000),
    })
    const session = await DebugSessionModel.create({
      workspace: WORKSPACE_ID,
      project: PROJECT_ID,
      name: 'v1 session',
      shortId: randomBytes(4).toString('hex'),
      sessionType: SessionType.MANUAL,
      creationReason: DebugSessionCreationReasonType.ISSUE,
      startedAt: new Date(),
      issues: [{
        issueHash: legacy.hash,
        issueComponentHash: legacy.componentHash,
        issueTitleHash: legacy.titleHash,
        traceId: newTraceId(),
        spanId: '3000000000000001',
      }],
    } as any)

    await run([fixture], { traceId, release })

    expect(await IssueModel.countDocuments({ workspace: WORKSPACE_ID, componentHash: legacy.componentHash } as any)).toBe(0)
    const documents = await IssueModel.find({ workspace: WORKSPACE_ID, componentHash: current.componentHash } as any).lean()
    // This release's document took the v2 key instead of getting a twin
    expect(documents.map(({ hash }) => hash).sort()).toEqual([current.hash, 'v1-staging-document'].sort())
    for (const document of documents) {
      expect(document).toMatchObject({
        titleHash: current.titleHash,
        title: current.title,
        // Triaged severity survives; the occurrence of a resolved issue reopens every document
        severity: IssueSeverityLevel.LOW,
        resolved: false,
      })
    }
    expect(documents.find(({ hash }) => hash === current.hash)).toMatchObject({ fingerprintVersion: 2, autoSeverity: false })

    expect((await DebugSessionModel.findById(session._id).lean())?.issues?.[0]).toMatchObject({
      issueHash: current.hash,
      issueComponentHash: current.componentHash,
      issueTitleHash: current.titleHash,
    })

    expect(occurrenceAlert(current.componentHash)?.isNewIssue).toBe(false)
    expect(alertPayloads().map(({ conditionType }) => conditionType))
      .toContain(AlertRuleConditionType.ISSUE_MARKED_AS_UNRESOLVED)
  })

  it('adopt the v2 document key in another environment when it occurs there', async () => {
    const fixture = { ...FIXTURES.mongoDupKeyA, environment: 'staging' }
    const traceId = newTraceId()
    const release = newRelease()
    const span = buildErrorSpan({ ...fixture, traceId, release })
    const current = getIssueFromSpan(span) as IIssue
    const legacy = getFingerprintV1(span) as NonNullable<ReturnType<typeof getFingerprintV1>>
    // A v1 document of this release in staging, already moved to the v2 component key
    await IssueModel.updateOne({ hash: 'v1-staging-document' } as any, { $set: { hash: legacy.hash } })

    await run([fixture], { traceId, release })

    expect(await IssueModel.countDocuments({ workspace: WORKSPACE_ID, componentHash: current.componentHash } as any)).toBe(2)
    expect(await IssueModel.exists({ hash: legacy.hash } as any)).toBeNull()
  })

  it('are not looked for once the occurrence\'s document has the v2 key', async () => {
    const fixture = { ...FIXTURES.statusOnlyInternal, service: 'ramp-v1-lookup' }
    const release = newRelease()
    const { spanIssueMap } = await run([fixture], { release })
    const { hash } = spanIssueMap[fixture.spanId]
    const legacyLookup = jest.spyOn(FingerprintV1, 'getFingerprintV1')

    // Not throttled, so the occurrence takes the full path
    await IssueOccurrenceThrottleCache.del(WORKSPACE_ID, PROJECT_ID, hash)
    await run([fixture], { release })
    expect(legacyLookup).not.toHaveBeenCalled()

    // A new release has no document yet: it may still be stored under the v1 key
    await run([fixture])
    expect(legacyLookup).toHaveBeenCalledTimes(1)
  })

  it('never leave two documents under one key when another replica stores it meanwhile', async () => {
    const fixture = { ...FIXTURES.mongoDupKeyA, service: 'ramp-v1-race', traceId: newTraceId(), release: newRelease() }
    const span = buildErrorSpan(fixture)
    const current = getIssueFromSpan(span) as IIssue
    const legacy = getFingerprintV1(span) as NonNullable<ReturnType<typeof getFingerprintV1>>
    const { fingerprintVersion: _version, autoSeverity: _auto, ...stored } = current as any
    await IssueModel.create({
      ...stored,
      hash: legacy.hash,
      componentHash: legacy.componentHash,
      titleHash: legacy.titleHash,
      title: legacy.title,
      lastSeen: new Date(),
    })
    // Right after this replica found the v1 document, another one stores the occurrence under the
    // v2 key: renaming the v1 document now would make it a twin
    const exists = IssueModel.exists.bind(IssueModel)
    jest.spyOn(IssueModel, 'exists').mockImplementation(((filter: any) => (
      filter?.hash === legacy.hash
        ? IssueModel.create({ ...current, lastSeen: new Date() }).then(() => exists(filter))
        : exists(filter)
    )) as any)

    await IssueService.createIssue({ ...current }, { getLegacyFingerprint: () => getFingerprintV1(span) })

    expect(await IssueModel.countDocuments({ workspace: WORKSPACE_ID, hash: current.hash } as any)).toBe(1)
  })
})

describe('Agents looking for an issue to fix', () => {
  it('never pick a symptom of another issue', async () => {
    const { _id, solution: _solution, ...template } = await IssueModel.findOne({ workspace: WORKSPACE_ID } as any).lean() as any
    const symptom = await IssueModel.create({
      ...template,
      hash: `symptom-${randomBytes(4).toString('hex')}`,
      componentHash: `symptom-${randomBytes(4).toString('hex')}`,
      resolved: false,
      archived: false,
      rootCause: { componentHash: template.componentHash, titleHash: template.titleHash, title: template.title, serviceName: 'api', linkedAt: new Date() },
      lastSeen: new Date(),
    })
    const others = { workspace: WORKSPACE_ID, componentHash: { $ne: symptom.componentHash } } as any
    // Everything else is fixed or being fixed: only the symptom is left
    const othersBefore = await IssueModel.find(others, { solution: 1 }).lean()
    await IssueModel.updateMany(others, { $set: { 'solution.inProgress': true } })
    const find = () => IssueModel.findIssueWithoutSolution({ workspace: WORKSPACE_ID, project: PROJECT_ID })

    expect(await find()).toBeUndefined()

    // Once the link expires it is an issue of its own again
    await IssueModel.updateMany({ workspace: WORKSPACE_ID, componentHash: symptom.componentHash } as any, {
      $set: { 'rootCause.linkedAt': new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) },
    })
    expect((await find())?.componentHash).toBe(symptom.componentHash)

    await Promise.all(othersBefore.map(({ _id: otherId, solution }) => IssueModel.updateOne(
      { _id: otherId },
      solution ? { $set: { solution } } : { $unset: { solution: 1 } },
    )))
    await IssueModel.deleteOne({ _id: symptom._id })
  })
})

describe('An error that only surfaced another one', () => {
  const caller: ErrorSpanFixture = {
    service: 'ramp-gateway',
    spanId: '2000000000000001',
    kind: 3,
    name: 'POST',
    startMs: 0,
    durationMs: 50,
    attributes: { 'http.request.method': 'POST', 'url.full': 'http://filings.internal/v1/filings', 'http.response.status_code': 500 },
    exception: {
      type: 'AxiosError',
      message: 'Request failed with status code 500',
      stacktrace: 'AxiosError: Request failed with status code 500\n    at settle (/srv/gw/node_modules/axios/lib/core/settle.js:19:12)\n    at Gateway.forward (/srv/gw/dist/gateway.js:40:11)',
    },
  }
  const answer: ErrorSpanFixture = {
    service: 'ramp-filings-service',
    spanId: '2000000000000002',
    parentSpanId: caller.spanId,
    kind: 2,
    name: 'POST /v1/filings',
    startMs: 5,
    durationMs: 30,
    attributes: { 'http.request.method': 'POST', 'http.route': '/v1/filings', 'http.response.status_code': 500 },
    exception: {
      type: 'RangeError',
      message: 'Invalid time value',
      stacktrace: 'RangeError: Invalid time value\n    at Date.toISOString (<anonymous>)\n    at FilingsService.schedule (/srv/app/dist/services/filings.service.js:88:31)',
    },
  }

  it('is linked to its root cause in the same trace, not announced, and listed under it', async () => {
    const { spanIssueMap } = await run([caller, answer])
    const symptom = spanIssueMap[caller.spanId]
    const cause = spanIssueMap[answer.spanId]

    expect(symptom.rootCause).toMatchObject({ componentHash: cause.componentHash, serviceName: 'ramp-filings-service' })
    expect(cause.rootCause?.componentHash).toBeUndefined()
    expect(occurrenceAlert(symptom.componentHash)?.isNewIssue).toBe(false)
    expect(occurrenceAlert(cause.componentHash)?.isNewIssue).toBe(true)

    const listed = await IssueModel.findIssues(
      { workspace: WORKSPACE_ID, project: PROJECT_ID, archived: false, excludeSymptoms: true } as any,
      { skip: 0, limit: 100 },
      undefined,
      IssueGroupBy.COMPONENT_HASH,
    )
    const listedHashes = listed.data.map(issue => issue.componentHash)
    expect(listedHashes).toContain(cause.componentHash)
    expect(listedHashes).not.toContain(symptom.componentHash)
  })

  it('is found by its keys (issue page, alert link) but left out of the listing unless asked for', async () => {
    jest.spyOn(MetricsService, 'getMetricsByHash').mockResolvedValue({})
    const symptom = await IssueModel.findOne({
      workspace: WORKSPACE_ID,
      'rootCause.componentHash': { $exists: true },
    } as any).lean() as IIssue
    const request = async (query: Record<string, unknown>) => {
      let body: any
      const res: any = { status: () => res, json: (data: unknown) => { body = data; return res } }
      const next = jest.fn()
      await listGroupedIssues({ params: { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }, query } as any, res, next)
      expect(next).not.toHaveBeenCalled()
      return body.data.map((issue: IIssue) => issue.componentHash)
    }

    expect(await request({ titleHash: symptom.titleHash, groupBy: IssueGroupBy.COMPONENT_HASH })).toContain(symptom.componentHash)
    expect(await request({})).not.toContain(symptom.componentHash)
    expect(await request({ includeSymptoms: true })).toContain(symptom.componentHash)
  })

  it('is linked when the root cause arrives in a later export of the trace', async () => {
    const traceId = newTraceId()
    const callerOnly = { ...caller, service: 'ramp-billing-gateway' }

    const first = await run([callerOnly], { traceId })
    const symptom = first.spanIssueMap[caller.spanId]
    expect(symptom.rootCause?.componentHash).toBeUndefined()

    const second = await run([{ ...answer, service: 'ramp-billing-service' }], { traceId })
    const cause = second.spanIssueMap[answer.spanId]

    const stored = await IssueModel.findOne({ hash: symptom.hash } as any).lean()
    expect(stored?.rootCause?.componentHash).toBe(cause.componentHash)
  })

  it('is linked when the link shows on a throttled occurrence', async () => {
    const release = newRelease()
    const callerOnly = { ...caller, service: 'ramp-ledger-gateway' }
    const first = await run([callerOnly], { release })
    const symptom = first.spanIssueMap[caller.spanId]

    // Same release: the caller's occurrence is throttled, only the cause is stored
    const second = await run([callerOnly, { ...answer, service: 'ramp-ledger-service' }], { release })
    const cause = second.spanIssueMap[answer.spanId]

    const stored = await IssueModel.findOne({ hash: symptom.hash } as any).lean()
    expect(stored?.rootCause?.componentHash).toBe(cause.componentHash)
  })

  it('is listed again when no trace showed the link for a week', async () => {
    const symptom = await IssueModel.findOne({
      workspace: WORKSPACE_ID,
      'rootCause.componentHash': { $exists: true },
    } as any).lean() as IIssue
    const listedHashes = async () => (await IssueModel.findIssues(
      { workspace: WORKSPACE_ID, project: PROJECT_ID, excludeSymptoms: true } as any,
      { skip: 0, limit: 100 },
      undefined,
      IssueGroupBy.COMPONENT_HASH,
    )).data.map(issue => issue.componentHash)

    expect(await listedHashes()).not.toContain(symptom.componentHash)

    await IssueModel.updateMany(
      { workspace: WORKSPACE_ID, componentHash: symptom.componentHash } as any,
      { $set: { 'rootCause.linkedAt': new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) } },
    )

    expect(await listedHashes()).toContain(symptom.componentHash)
  })
})

describe('Bulk updates', () => {
  let componentHash: string

  beforeAll(async () => {
    const issue = await IssueModel.findOne({ workspace: WORKSPACE_ID, title: /ECONNREFUSED/ } as any).lean()
    componentHash = issue?.componentHash as string
  })

  const update = (payload: Record<string, unknown>) => IssueUpdateService.bulkUpdateIssues(
    WORKSPACE_ID,
    PROJECT_ID,
    { componentHash: [componentHash] },
    payload as any,
  )
  const conditionTypes = () => alertPayloads().map(({ conditionType }) => conditionType)

  it('resolving lets the next occurrence through as a regression', async () => {
    const documents = await IssueModel.find({ workspace: WORKSPACE_ID, componentHash } as any).lean()
    await Promise.all(documents.map(({ hash }) => IssueOccurrenceThrottleCache.set(WORKSPACE_ID, PROJECT_ID, hash)))

    await update({ resolved: true })

    await eventually(async () => {
      for (const { hash } of documents) {
        expect(await redis.get(`${await throttleKeyPrefix()}${WORKSPACE_ID}:${PROJECT_ID}:${hash}`)).toBeNull()
      }
    })
  })

  it('reopening alerts once per issue, not once per environment and release', async () => {
    await update({ resolved: false })

    await eventually(() => expect(conditionTypes()).toEqual([AlertRuleConditionType.ISSUE_MARKED_AS_UNRESOLVED]))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(conditionTypes()).toEqual([AlertRuleConditionType.ISSUE_MARKED_AS_UNRESOLVED])
  })

  it('a change of many issues at once alerts no rule', async () => {
    const template = await IssueModel.findOne({ workspace: WORKSPACE_ID, componentHash } as any).lean() as any
    const componentHashes = Array.from({ length: MAX_BULK_TRANSITION_ALERTS + 1 }, (_, i) => `bulk-${i}-${randomBytes(4).toString('hex')}`)
    await IssueModel.insertMany(componentHashes.map((bulkHash) => {
      const { _id, ...rest } = template
      return { ...rest, hash: bulkHash, componentHash: bulkHash, resolved: true }
    }))
    ;(AlertService.sendAlert as jest.Mock).mockClear()

    await IssueUpdateService.bulkUpdateIssues(WORKSPACE_ID, PROJECT_ID, { componentHash: componentHashes }, { resolved: false } as any)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(conditionTypes()).toEqual([])

    await IssueUpdateService.bulkUpdateIssues(WORKSPACE_ID, PROJECT_ID, { componentHash: componentHashes.slice(0, 2) }, { resolved: true } as any)
    await IssueUpdateService.bulkUpdateIssues(WORKSPACE_ID, PROJECT_ID, { componentHash: componentHashes.slice(0, 2) }, { resolved: false } as any)
    await eventually(() => expect(conditionTypes()).toEqual([
      AlertRuleConditionType.ISSUE_MARKED_AS_UNRESOLVED,
      AlertRuleConditionType.ISSUE_MARKED_AS_UNRESOLVED,
    ]))
    await IssueModel.deleteMany({ workspace: WORKSPACE_ID, componentHash: { $in: componentHashes } } as any)
  })

  it('a first triage to high is announced as such even after a guessed severity', async () => {
    await update({ severity: IssueSeverityLevel.HIGH })
    await eventually(() => expect(conditionTypes()).toEqual([AlertRuleConditionType.NEW_ISSUE_SEVERITY_MARKED_AS_HIGH]))

    await update({ severity: IssueSeverityLevel.MEDIUM })
    await update({ severity: IssueSeverityLevel.HIGH })
    await eventually(() => expect(conditionTypes()).toEqual([
      AlertRuleConditionType.NEW_ISSUE_SEVERITY_MARKED_AS_HIGH,
      AlertRuleConditionType.EXISTING_ISSUE_SEVERITY_MARKED_AS_HIGH,
    ]))
  })
})

describe('Grouped issue list', () => {
  const list = (filter: Record<string, unknown>) => IssueModel.findIssues(
    { workspace: WORKSPACE_ID, project: PROJECT_ID, ...filter } as any,
    { skip: 0, limit: 100 },
    undefined,
    IssueGroupBy.COMPONENT_HASH,
  )

  it('shows an issue by its least resolved and most severe document', async () => {
    const issue = await IssueModel.findOne({ workspace: WORKSPACE_ID, title: /ECONNREFUSED/ } as any).lean()
    const componentHash = issue?.componentHash as string
    const documents = await IssueModel.find({ workspace: WORKSPACE_ID, componentHash } as any).sort({ lastSeen: -1 })
    // The most recent document is resolved and low; an older one still occurs and is high
    await IssueModel.updateOne({ _id: documents[0]._id }, { $set: { resolved: true, severity: IssueSeverityLevel.LOW } })
    await IssueModel.updateOne({ _id: documents[1]._id }, { $set: { resolved: false, severity: IssueSeverityLevel.HIGH } })

    const unresolved = await list({ componentHash, resolved: false })
    expect(unresolved.data).toHaveLength(1)
    expect(unresolved.data[0]).toMatchObject({ resolved: false, severity: IssueSeverityLevel.HIGH })
    // The most recent document's metadata, fetched for the page's groups only
    expect(unresolved.data[0].metadata).toEqual(documents[0].toObject().metadata)
    expect(unresolved.data[0]._id.toString()).toBe(documents[0]._id.toString())
    expect(unresolved.cursor.total).toBe(1)

    expect((await list({ componentHash, resolved: true })).data).toHaveLength(0)
    expect((await list({ componentHash, severity: IssueSeverityLevel.HIGH })).data).toHaveLength(1)
    expect((await list({ componentHash, severity: IssueSeverityLevel.LOW })).data).toHaveLength(0)
  })
})

const throttleKeyPrefix = async () => (await import('../src/config')).REDIS_SESSION_RECORDING_ISSUE_THROTTLE_CACHE_PREFIX
