// The flow of a trace is built once no spans of the trace have arrived for the quiet period.
// The spans arrive in several batches, on any replica: Redis holds them and decides, in one
// step, whether the trace is quiet and who gets its spans. Nothing waits for a Redis
// key-expired event (the test Redis has them off, as managed Redis does).
jest.mock('../src/config', () => ({
  ...jest.requireActual('../src/config'),
  FLOW_QUIET_PERIOD_MS: 1000,
}))

import mongo, { ObjectId } from '@multiplayer/mongo'
import redis, { client as redisClient } from '@multiplayer/redis'
import { FlowModel, FlowMetadataModel, RadarDetectionModel } from '@multiplayer/models'
import { type OtelSpanCh } from '@multiplayer/types'
import {
  ATTR_MULTIPLAYER_WORKSPACE_ID,
  ATTR_MULTIPLAYER_PROJECT_ID,
  ATTR_MULTIPLAYER_INTEGRATION_ID,
} from '@multiplayer-app/session-recorder-node'
import { FlowCache } from '../src/cache'
import * as FlowService from '../src/services/flow.service'
import { ESpanKind, type ICachedFlow } from '../src/types'

const QUIET_MS = 1000
const WORKSPACE_ID = new ObjectId().toString()
const PROJECT_ID = new ObjectId().toString()
const INTEGRATION_ID = new ObjectId().toString()

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const until = async <T>(read: () => Promise<T | null | undefined>, timeoutMs = 3000): Promise<T> => {
  const deadline = Date.now() + timeoutMs

  for (;;) {
    const value = await read()

    if (value) {
      return value
    }

    if (Date.now() > deadline) {
      throw new Error('Timed out')
    }

    await sleep(25)
  }
}

let traceNumber = 0
const newTraceId = () => `trace-${Date.now()}-${traceNumber += 1}`

const span = (traceId: string, overrides: Partial<OtelSpanCh> & { SpanAttributes?: Record<string, any> }): OtelSpanCh => ({
  TraceId: traceId,
  Timestamp: new Date().toISOString(),
  Duration: 10,
  Events: [],
  Links: [],
  ...overrides,
  ResourceAttributes: {
    [ATTR_MULTIPLAYER_INTEGRATION_ID]: INTEGRATION_ID,
    'deployment.environment': 'prod',
  },
  SpanAttributes: {
    [ATTR_MULTIPLAYER_WORKSPACE_ID]: WORKSPACE_ID,
    [ATTR_MULTIPLAYER_PROJECT_ID]: PROJECT_ID,
    ...overrides.SpanAttributes,
  },
} as unknown as OtelSpanCh)

// A request to orders-api that calls billing-api: each service exports its own spans
const ordersSpans = (traceId: string, route = '/orders', serviceName = 'orders-api', method = 'GET') => [
  span(traceId, {
    SpanId: 'orders-server',
    ServiceName: serviceName,
    SpanName: `GET ${route}`,
    SpanKind: ESpanKind.SPAN_KIND_SERVER as any,
    SpanAttributes: { 'http.method': method, 'http.route': route, 'http.status_code': 200 },
  }),
  span(traceId, {
    SpanId: 'orders-client',
    ParentSpanId: 'orders-server',
    ServiceName: serviceName,
    SpanName: 'GET',
    SpanKind: ESpanKind.SPAN_KIND_CLIENT as any,
    SpanAttributes: { 'http.method': 'GET', 'http.status_code': 200 },
  }),
]

const billingSpans = (traceId: string) => [
  span(traceId, {
    SpanId: 'billing-server',
    ParentSpanId: 'orders-client',
    ServiceName: 'billing-api',
    SpanName: 'GET /invoices',
    SpanKind: ESpanKind.SPAN_KIND_SERVER as any,
    SpanAttributes: { 'http.method': 'GET', 'http.route': '/invoices', 'http.status_code': 200 },
  }),
]

const inEnvironment = (environment: string, spans: OtelSpanCh[]) => spans.map(_span => ({
  ..._span,
  ResourceAttributes: { ..._span.ResourceAttributes, 'deployment.environment': environment },
}))

const flowOf = (route: string) => FlowMetadataModel
  .findOne({ workspace: WORKSPACE_ID, project: PROJECT_ID, name: `GET ${route}` } as any)
  .lean() as Promise<any>

const batch = (name: string): ICachedFlow => ({
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  integrationId: INTEGRATION_ID,
  sequence: [{ spanId: name, componentName: name, name, kind: ESpanKind.SPAN_KIND_SERVER }],
})

beforeAll(async () => {
  await mongo.connect()
  await redis.connect()
})

afterAll(async () => {
  await Promise.all([
    FlowMetadataModel.deleteMany({ workspace: WORKSPACE_ID } as any),
    FlowModel.deleteMany({ workspaceId: WORKSPACE_ID }),
    RadarDetectionModel.deleteMany({ workspaceId: WORKSPACE_ID }),
  ])
  await redis.disconnect()
  await mongo.disconnect()
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('the spans of a trace, held until the trace is quiet', () => {
  it('are all kept when batches arrive at the same time', async () => {
    const traceId = newTraceId()
    const names = Array.from({ length: 20 }, (_, index) => `service-${index}`)

    await Promise.all(names.map(name => FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch(name))))
    await sleep(QUIET_MS + 150)

    const { batches } = await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)
    expect(batches?.map(({ sequence }) => sequence[0].name).sort()).toEqual([...names].sort())
  })

  it('are not given out while batches still arrive, and each batch restarts the wait', async () => {
    const traceId = newTraceId()

    await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('first'))
    await sleep(QUIET_MS / 2)
    const early = await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)
    expect(early.batches).toBeUndefined()
    expect(early.waitMs).toBeGreaterThan(0)
    expect(early.waitMs).toBeLessThanOrEqual(QUIET_MS / 2)

    await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('second'))
    const restarted = await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)
    expect(restarted.waitMs).toBeGreaterThan(early.waitMs as number)
    expect(restarted.waitMs).toBeLessThanOrEqual(QUIET_MS)

    await sleep(QUIET_MS + 150)
    const { batches } = await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)
    expect(batches?.map(({ sequence }) => sequence[0].name)).toEqual(['first', 'second'])
  })

  it('go to one replica only', async () => {
    const traceId = newTraceId()
    await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('first'))
    await sleep(QUIET_MS + 150)

    const taken = await Promise.all(Array.from({ length: 10 }, () => FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)))

    expect(taken.filter(({ batches }) => batches?.length)).toHaveLength(1)
    expect(taken.filter(({ batches }) => batches && !batches.length)).toHaveLength(9)
  })

  it('start over with a batch that arrives after they were taken', async () => {
    const traceId = newTraceId()
    await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('first'))
    await sleep(QUIET_MS + 150)
    await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)

    await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('late'))
    expect((await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)).waitMs).toBeGreaterThan(0)

    await sleep(QUIET_MS + 150)
    const { batches } = await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)
    expect(batches?.map(({ sequence }) => sequence[0].name)).toEqual(['late'])
  })

  it('are dropped by Redis when no replica takes them', async () => {
    const traceId = newTraceId()
    await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('first'))

    const [key] = await redisClient.keys(`*${traceId}`)
    const ttl = await redisClient.pTTL(key)

    expect(ttl).toBeGreaterThan(QUIET_MS)
    expect(ttl).toBeLessThanOrEqual(3 * QUIET_MS)
  })
})

describe('the flow of a trace', () => {
  it('is built once the trace is quiet, from the spans of every batch', async () => {
    const traceId = newTraceId()

    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, ordersSpans(traceId))
    await sleep(QUIET_MS * 0.6)
    // Another service's spans, before the first batch's wait is over
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, billingSpans(traceId))

    // The first batch's wait is over, the trace's is not
    await sleep(QUIET_MS * 0.6)
    expect(await flowOf('/orders')).toBeNull()

    const metadata = await until(() => flowOf('/orders'))
    expect(metadata.componentNames.sort()).toEqual(['billing-api', 'orders-api'])
    expect(metadata.environmentNames).toEqual(['prod'])

    const flow = await FlowService.getFlowById(metadata.id)
    expect([...new Set(flow?.sequence.map(({ componentName }) => componentName))].sort()).toEqual(['billing-api', 'orders-api'])
  })

  it('is built by the next trace of the endpoint when the replica holding the first one stopped', async () => {
    const lost = newTraceId()
    // Appended, and the replica's timer is gone with it
    await FlowCache.append(WORKSPACE_ID, PROJECT_ID, lost, batch('orders-api'))
    await sleep(QUIET_MS + 300)
    expect(await flowOf('/refunds')).toBeNull()

    const traceId = newTraceId()
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, [
      ...ordersSpans(traceId, '/refunds'),
      ...billingSpans(traceId),
    ])

    expect((await until(() => flowOf('/refunds'))).componentNames.sort()).toEqual(['billing-api', 'orders-api'])
  })

  it('is not built from a trace that is not one request (no root span)', async () => {
    const traceId = newTraceId()

    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, billingSpans(traceId))
    await sleep(QUIET_MS + 500)

    expect(await FlowMetadataModel.countDocuments({ workspace: WORKSPACE_ID, name: 'GET /invoices' } as any)).toBe(0)
    // Its spans are not left in Redis either
    expect(await redisClient.keys(`*${traceId}`)).toEqual([])
  })

  it('is built once per endpoint: a later trace of the endpoint changes nothing', async () => {
    const first = newTraceId()
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, [...ordersSpans(first, '/carts'), ...billingSpans(first)])
    const built = await until(() => flowOf('/carts'))

    const second = newTraceId()
    await FlowService.saveTemporaryFlowData(
      WORKSPACE_ID,
      PROJECT_ID,
      inEnvironment('staging', [...ordersSpans(second, '/carts'), ...billingSpans(second)]),
    )
    await sleep(QUIET_MS + 300)

    const after = await flowOf('/carts')
    expect(after.environmentNames).toEqual(['prod'])
    expect(after.updatedAt).toEqual(built.updatedAt)
    expect(await FlowMetadataModel.countDocuments({ workspace: WORKSPACE_ID, name: 'GET /carts' } as any)).toBe(1)
  })

  it('is the same endpoint however the service and the route are written', async () => {
    const route = '/users/:userId/orders'
    const first = newTraceId()
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, [
      ...ordersSpans(first, route, 'Orders API', 'get'),
      ...billingSpans(first),
    ])
    const built = await until(() => flowOf(route))

    // The id of the endpoint's detection
    expect(built.rootSpanId).toBe(
      `${WORKSPACE_ID}:${PROJECT_ID}:ENDPOINT:orders-api:HTTP:GET:${encodeURIComponent('/users/{userId}/orders')}:`,
    )

    // Known from the request's first span alone: nothing of the trace is kept
    const append = jest.spyOn(FlowCache, 'append')
    const second = newTraceId()
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, ordersSpans(second, route, 'Orders API', 'get'))

    expect(append).not.toHaveBeenCalled()
  })

  it('keeps no batch of a trace whose endpoint has a flow, whichever arrives first', async () => {
    const first = newTraceId()
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, [...ordersSpans(first, '/payments'), ...billingSpans(first)])
    await until(() => flowOf('/payments'))

    const traceId = newTraceId()
    // Before the batch that names the endpoint
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, billingSpans(traceId))
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, ordersSpans(traceId, '/payments'))
    // And after it
    expect(await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('late'))).toBe(false)

    await sleep(QUIET_MS + 150)
    expect(await FlowCache.takeIfQuiet(WORKSPACE_ID, PROJECT_ID, traceId)).toEqual({ batches: [] })
    // Still so once the quiet period is over: nothing took the trace's mark for its spans
    expect(await FlowCache.append(WORKSPACE_ID, PROJECT_ID, traceId, batch('later still'))).toBe(false)
  })

  it('is not built again by a trace whose first span does not name the endpoint', async () => {
    // A browser calls the API: the request's first span is the client's, with no route
    const browserTrace = (traceId: string) => [
      span(traceId, {
        SpanId: 'web-client',
        ServiceName: 'web-app',
        SpanName: 'GET',
        SpanKind: ESpanKind.SPAN_KIND_CLIENT as any,
        SpanAttributes: { 'http.method': 'GET', 'http.status_code': 200 },
      }),
      span(traceId, {
        SpanId: 'orders-server',
        ParentSpanId: 'web-client',
        ServiceName: 'orders-api',
        SpanName: 'GET /checkout',
        SpanKind: ESpanKind.SPAN_KIND_SERVER as any,
        SpanAttributes: { 'http.method': 'GET', 'http.route': '/checkout', 'http.status_code': 200 },
      }),
    ]

    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, browserTrace(newTraceId()))
    const built = await until(() => flowOf('/checkout'))

    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, inEnvironment('staging', browserTrace(newTraceId())))
    await sleep(QUIET_MS + 300)

    const after = await flowOf('/checkout')
    expect(after.environmentNames).toEqual(['prod'])
    expect(after.updatedAt).toEqual(built.updatedAt)
  })

  it('is built again once it was deleted', async () => {
    const first = newTraceId()
    await FlowService.saveTemporaryFlowData(WORKSPACE_ID, PROJECT_ID, [...ordersSpans(first, '/returns'), ...billingSpans(first)])
    const built = await until(() => flowOf('/returns'))

    await Promise.all([
      FlowService.deleteFlowById(built.id),
      FlowMetadataModel.deleteFlowMetadataById(built.id),
    ])

    const second = newTraceId()
    await FlowService.saveTemporaryFlowData(
      WORKSPACE_ID,
      PROJECT_ID,
      inEnvironment('staging', [...ordersSpans(second, '/returns'), ...billingSpans(second)]),
    )

    expect((await until(() => flowOf('/returns'))).environmentNames).toEqual(['staging'])
  })

  it('does not fail the timer it runs on when Redis does', async () => {
    jest.spyOn(FlowCache, 'takeIfQuiet').mockRejectedValue(new Error('Redis is down'))

    await expect(FlowService.buildFlowIfQuiet(WORKSPACE_ID, PROJECT_ID, newTraceId())).resolves.toBeUndefined()
  })
})
