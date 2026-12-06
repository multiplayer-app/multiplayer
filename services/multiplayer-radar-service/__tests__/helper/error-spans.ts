import {
  ATTR_MULTIPLAYER_WORKSPACE_ID,
  ATTR_MULTIPLAYER_PROJECT_ID,
  ATTR_MULTIPLAYER_INTEGRATION_ID,
} from '@multiplayer-app/session-recorder-node'
import type { OtelSpanCh } from '@multiplayer/types'
import { convertExportTraceToCh } from '../../src/libs/otlp.lib'
import type { IExportTraceServiceRequest } from '../../src/types'

// Error spans shaped like the ones seen in production (customer data replaced), as the collector's
// error pipeline forwards them: OTLP JSON, error spans only.

export const FIXTURE_WORKSPACE_ID = '6b0d395e5e8b06dcd6d530e0'
export const FIXTURE_PROJECT_ID = '6b0d39615e8b06dcd6d53140'
export const FIXTURE_INTEGRATION_ID = '6b0d39615e8b06dcd6d53141'
// A plain OTel trace id: no Multiplayer session prefix (API clients, consumers, jobs)
export const FIXTURE_TRACE_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

type AttributeValue = string | number | boolean

const kv = (attributes: Record<string, AttributeValue | undefined>) => Object.entries(attributes)
  .filter(([, value]) => value !== undefined)
  .map(([key, value]) => ({
    key,
    value: typeof value === 'number'
      ? { intValue: value }
      : typeof value === 'boolean'
        ? { boolValue: value }
        : { stringValue: value },
  }))

export interface ErrorSpanFixture {
  service?: string
  release?: string
  environment?: string
  sdkLanguage?: string
  traceId?: string
  spanId: string
  parentSpanId?: string
  name?: string
  kind: number
  startMs?: number
  durationMs?: number
  attributes?: Record<string, AttributeValue | undefined>
  status?: { code: number, message?: string }
  exception?: { type?: string, message?: string, stacktrace?: string }
  // Where the SDK put the exception: an `exception` event (OTel recordException) or span
  // attributes (SessionRecorderSdk.captureException)
  exceptionAs?: 'event' | 'attributes'
}

const BASE_TIME_MS = Date.UTC(2026, 11, 5, 12, 0, 0)

export const buildErrorTraceRequest = (fixtures: ErrorSpanFixture[]): IExportTraceServiceRequest => ({
  resourceSpans: fixtures.map((fixture) => {
    const start = BASE_TIME_MS + (fixture.startMs || 0)
    const exceptionAttributes = fixture.exception
      ? {
        'exception.type': fixture.exception.type,
        'exception.message': fixture.exception.message,
        'exception.stacktrace': fixture.exception.stacktrace,
      }
      : {}

    return {
      resource: {
        attributes: kv({
          'service.name': fixture.service || 'ramp-web-api',
          'service.version': fixture.release || 'main-3fd6c23',
          'deployment.environment': fixture.environment || 'prod',
          'telemetry.sdk.language': fixture.sdkLanguage || 'nodejs',
        }),
      },
      scopeSpans: [{
        scope: { name: 'fixture' },
        spans: [{
          traceId: fixture.traceId || FIXTURE_TRACE_ID,
          spanId: fixture.spanId,
          ...fixture.parentSpanId ? { parentSpanId: fixture.parentSpanId } : {},
          name: fixture.name || 'span',
          kind: fixture.kind,
          startTimeUnixNano: String(start * 1e6),
          endTimeUnixNano: String((start + (fixture.durationMs ?? 5)) * 1e6),
          attributes: kv({
            [ATTR_MULTIPLAYER_WORKSPACE_ID]: FIXTURE_WORKSPACE_ID,
            [ATTR_MULTIPLAYER_PROJECT_ID]: FIXTURE_PROJECT_ID,
            [ATTR_MULTIPLAYER_INTEGRATION_ID]: FIXTURE_INTEGRATION_ID,
            ...fixture.attributes,
            ...fixture.exceptionAs === 'attributes' ? exceptionAttributes : {},
          }),
          status: fixture.status || { code: 2, message: fixture.exception?.message },
          events: fixture.exception && fixture.exceptionAs !== 'attributes'
            ? [{
              name: 'exception',
              timeUnixNano: String((start + 1) * 1e6),
              attributes: kv(exceptionAttributes),
            }]
            : [],
          links: [],
        }],
      }],
    }
  }),
} as any)

export const buildErrorSpan = (fixture: ErrorSpanFixture): OtelSpanCh =>
  convertExportTraceToCh(buildErrorTraceRequest([fixture]))[0]

const NODE_STACK = (header: string) => `${header}
    at FilingsService.create (/srv/app/dist/services/filings.service.js:214:19)
    at async createFiling (/srv/app/dist/routes/filings/create.js:31:20)
    at Layer.handle [as handle_request] (/srv/app/node_modules/express/lib/router/layer.js:95:5)
    at next (/srv/app/node_modules/express/lib/router/route.js:149:13)
    at processTicksAndRejections (node:internal/process/task_queues:105:5)`

const WEB_STACK = (chunk: string) => `ReferenceError: structuredClone is not defined
    at https://app.example.com/static/js/${chunk}:2:417230
    at Array.reduce (<anonymous>)
    at children.onClick (https://app.example.com/static/js/${chunk}:2:418102)
    at Object._e (https://app.example.com/static/js/${chunk}:2:91233)
    at Be (https://app.example.com/static/js/${chunk}:2:91380)`

// Named fixtures: the golden v1 keys in issue-fingerprint.test.ts are computed from these
export const FIXTURES: Record<string, ErrorSpanFixture> = {
  serverException500: {
    spanId: '1000000000000001',
    kind: 2,
    name: 'POST /v1/filings',
    attributes: { 'http.request.method': 'POST', 'http.route': '/v1/filings', 'http.response.status_code': 500 },
    exception: {
      type: 'TypeError',
      message: 'Cannot read properties of undefined (reading \'accountId\')',
      stacktrace: NODE_STACK('TypeError: Cannot read properties of undefined (reading \'accountId\')'),
    },
  },
  serverValidation400: {
    service: 'ramp-auth-service',
    spanId: '1000000000000002',
    kind: 2,
    name: 'POST /v1/auth',
    attributes: { 'http.request.method': 'POST', 'http.route': '/v1/auth', 'http.response.status_code': 400 },
    exceptionAs: 'attributes',
    status: { code: 0 },
    exception: {
      type: 'InputValidationError',
      message: '"body.clientId" is required',
      stacktrace: NODE_STACK('InputValidationError: "body.clientId" is required'),
    },
  },
  webChunkA: {
    service: 'ramp-web-app',
    release: 'main-b2726c0',
    environment: 'production',
    sdkLanguage: 'webjs',
    spanId: '1000000000000003',
    kind: 1,
    exception: { type: 'ReferenceError', message: 'structuredClone is not defined', stacktrace: WEB_STACK('main.b2726c0a.js') },
  },
  webChunkB: {
    service: 'ramp-web-app',
    release: 'main-37482f7',
    environment: 'production',
    sdkLanguage: 'webjs',
    spanId: '1000000000000004',
    kind: 1,
    exception: { type: 'ReferenceError', message: 'structuredClone is not defined', stacktrace: WEB_STACK('main.37482f7e.js') },
  },
  mongoDupKeyA: {
    spanId: '1000000000000005',
    kind: 1,
    exception: {
      type: '11000',
      message: 'E11000 duplicate key error collection: irc.filings index: accountId_1_trackingNumber_1_source_1 dup key: { accountId: "65f1c2a9e4b0a1b2c3d4e5f6", trackingNumber: "QBEC-133024317", source: "PUBLIC" }',
      stacktrace: NODE_STACK('MongoServerError: E11000 duplicate key error collection: irc.filings'),
    },
  },
  mongoDupKeyB: {
    spanId: '1000000000000006',
    kind: 1,
    exception: {
      type: '11000',
      message: 'E11000 duplicate key error collection: irc.filings index: accountId_1_trackingNumber_1_source_1 dup key: { accountId: "65f1c2a9e4b0a1b2c3d4e5f6", trackingNumber: "GREY-G135177799", source: "PUBLIC" }',
      stacktrace: NODE_STACK('MongoServerError: E11000 duplicate key error collection: irc.filings'),
    },
  },
  dnsTrailingDot: {
    service: 'ramp-search-service',
    spanId: '1000000000000007',
    kind: 3,
    name: 'GET',
    attributes: { 'http.request.method': 'GET', 'url.full': 'http://metadata.google.internal./computeMetadata/v1/instance' },
    exception: {
      type: 'ENOTFOUND',
      message: 'getaddrinfo ENOTFOUND metadata.google.internal.',
      stacktrace: 'Error: getaddrinfo ENOTFOUND metadata.google.internal.\n    at GetAddrInfoReqWrap.onlookupall [as oncomplete] (node:dns:120:26)',
    },
  },
  dnsNoDot: {
    service: 'ramp-search-service',
    spanId: '1000000000000008',
    kind: 3,
    name: 'GET',
    attributes: { 'http.request.method': 'GET', 'url.full': 'http://metadata.google.internal/computeMetadata/v1/instance' },
    exception: {
      type: 'ENOTFOUND',
      message: 'getaddrinfo ENOTFOUND metadata.google.internal',
      stacktrace: 'Error: getaddrinfo ENOTFOUND metadata.google.internal\n    at GetAddrInfoReqWrap.onlookupall [as oncomplete] (node:dns:120:26)',
    },
  },
  statusOnlyInternal: {
    service: 'ramp-messaging-service',
    spanId: '1000000000000009',
    kind: 1,
    status: { code: 2, message: 'connect ECONNREFUSED 10.0.3.7:4000' },
  },
}
