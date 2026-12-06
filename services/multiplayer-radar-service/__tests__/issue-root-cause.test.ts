import { findRootCauses, TraceErrorEntry } from '../src/services/issue-root-cause.service'
import { ESpanKind } from '../src/types'

let nextSpan = 1
const entry = (patch: Partial<TraceErrorEntry>): TraceErrorEntry => {
  const spanId = patch.spanId || `span-${nextSpan++}`
  return {
    spanId,
    kind: ESpanKind.SPAN_KIND_INTERNAL,
    startMs: 0,
    endMs: 100,
    serviceName: 'api',
    title: 'boom',
    titleHash: `title-${patch.title || 'boom'}`,
    componentHash: `component-${spanId}`,
    ...patch,
  }
}

describe('Root causes in a trace', () => {
  it('link a failed outgoing request to the error of the service that answered it', () => {
    const client = entry({ spanId: 'client', kind: ESpanKind.SPAN_KIND_CLIENT, title: 'Request failed with status code 500', serviceName: 'gateway' })
    const server = entry({ spanId: 'server', kind: ESpanKind.SPAN_KIND_SERVER, parentSpanId: 'client', title: 'Cannot read properties of undefined', serviceName: 'filings' })

    const roots = findRootCauses([client, server])

    expect(roots.get('client')).toBe(server)
    expect(roots.has('server')).toBe(false)
  })

  it('link an error rethrown by callers to where it was raised: the deepest descendant', () => {
    const handler = entry({ spanId: 'handler', title: 'connect ECONNREFUSED' })
    const service = entry({ spanId: 'service', parentSpanId: 'handler', title: 'connect ECONNREFUSED' })
    const query = entry({ spanId: 'query', parentSpanId: 'service', title: 'connect ECONNREFUSED' })

    const roots = findRootCauses([handler, service, query])

    expect(roots.get('handler')).toBe(query)
    expect(roots.get('service')).toBe(query)
    expect(roots.has('query')).toBe(false)
  })

  it('follow links to the end of the chain', () => {
    const edge = entry({ spanId: 'edge', kind: ESpanKind.SPAN_KIND_CLIENT, title: 'Bad gateway' })
    const server = entry({ spanId: 'srv', kind: ESpanKind.SPAN_KIND_SERVER, parentSpanId: 'edge', title: 'E11000 duplicate key' })
    const db = entry({ spanId: 'db', parentSpanId: 'srv', title: 'E11000 duplicate key' })

    expect(findRootCauses([edge, server, db]).get('edge')).toBe(db)
  })

  it('do not link parallel calls that failed alike, even when one ran inside the other\'s time window', () => {
    // A handler [0, 100] calls B [10, 60] and C [20, 50] in parallel: C is nested in B's window
    const handler = entry({ spanId: 'handler', startMs: 0, endMs: 100, title: 'Cannot place order' })
    const b = entry({ spanId: 'call-b', parentSpanId: 'handler', startMs: 10, endMs: 60, title: 'Request failed with status code 500' })
    const c = entry({ spanId: 'call-c', parentSpanId: 'handler', startMs: 20, endMs: 50, title: 'Request failed with status code 500' })

    expect(findRootCauses([handler, b, c]).size).toBe(0)
  })

  it('do not link through a span that did not fail: the chain is unknown', () => {
    const handler = entry({ spanId: 'handler', title: 'timeout' })
    // Its parent (`middle`) is not an error span, so not in the trace's entries
    const query = entry({ spanId: 'query', parentSpanId: 'middle', title: 'timeout' })

    expect(findRootCauses([handler, query]).size).toBe(0)
  })

  it('never link an issue to itself: retries of one failing call are one issue', () => {
    const first = entry({ spanId: 'try-1', startMs: 0, componentHash: 'same' })
    const second = entry({ spanId: 'try-2', startMs: 200, componentHash: 'same' })

    expect(findRootCauses([first, second]).size).toBe(0)
  })

  it('leave unrelated errors alone', () => {
    expect(findRootCauses([
      entry({ title: 'a' }),
      entry({ title: 'b' }),
      entry({ kind: ESpanKind.SPAN_KIND_SERVER, parentSpanId: 'not-in-trace', title: 'c' }),
    ]).size).toBe(0)
  })

  it('terminate on a cycle', () => {
    const a = entry({ spanId: 'a', kind: ESpanKind.SPAN_KIND_CLIENT, parentSpanId: 'b', title: 'x' })
    const b = entry({ spanId: 'b', kind: ESpanKind.SPAN_KIND_SERVER, parentSpanId: 'a', title: 'y' })

    expect(() => findRootCauses([a, b])).not.toThrow()
  })
})
