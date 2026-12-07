import { duckdbStore } from '../../src/store/duckdb/duckdb.store'

beforeAll(async () => {
  await duckdbStore.connect()
})

afterAll(async () => {
  await duckdbStore.disconnect()
})

describe('duckdbStore connection', () => {
  it('reports connected after connect()', async () => {
    expect(await duckdbStore.connected()).toBe(true)
  })
})

describe('generic CRUD passthrough', () => {
  it('select/insert/countTotal round-trip a plain append-only table', async () => {
    const table = 'debug_session.rrweb_events'
    await duckdbStore.insert(table, [{
      id: 'rrweb-1',
      workspaceId: 'w5',
      projectId: 'p5',
      debugSessionId: 'ds1',
      type: 2,
      data: '{}',
      timestamp: new Date().toISOString(),
    }])

    const rows = await duckdbStore.select(table, { debugSessionId: 'ds1' })
    const count = await duckdbStore.countTotal(table, { debugSessionId: 'ds1' })

    expect(rows).toHaveLength(1)
    expect(count).toBe(1)
  })
})

describe('insert', () => {
  const table = 'debug_session.rrweb_events'
  const row = (debugSessionId: string, id: number) => ({
    id: `${debugSessionId}-${id}`,
    workspaceId: 'w6',
    projectId: 'p6',
    debugSessionId,
    type: 2,
    data: '{}',
    timestamp: new Date().toISOString(),
  })

  it('stores all the rows of a call or none of them', async () => {
    await expect(duckdbStore.insert(table, [
      row('atomic', 1),
      row('atomic', 2),
      { ...row('atomic', 3), notAColumn: 1 },
    ])).rejects.toThrow()

    // A caller that tries again must not find its first rows already stored
    expect(await duckdbStore.countTotal(table, { debugSessionId: 'atomic' })).toBe(0)

    await duckdbStore.insert(table, [row('atomic', 1), row('atomic', 2), row('atomic', 3)])
    expect(await duckdbStore.countTotal(table, { debugSessionId: 'atomic' })).toBe(3)
  })

  it('stores the rows of calls made at once', async () => {
    await Promise.all([...Array(20).keys()].map(call =>
      duckdbStore.insert(table, [...Array(50).keys()].map(n => row('concurrent', call * 50 + n)))))

    expect(await duckdbStore.countTotal(table, { debugSessionId: 'concurrent' })).toBe(1000)
  })

  it('takes a single row and no rows', async () => {
    await duckdbStore.insert(table, row('single', 1))
    await duckdbStore.insert(table, [])

    expect(await duckdbStore.countTotal(table, { debugSessionId: 'single' })).toBe(1)
  })
})

describe('getConnection: race with an in-flight connect()', () => {
  it('a query issued while connect() is still running waits for it instead of throwing "Not connected"', async () => {
    await duckdbStore.disconnect()

    const connectPromise = duckdbStore.connect()
    // Fired in the same tick, before connect() has resolved - this is the exact race
    // that used to throw "[DUCKDB] Not connected - call Store.connect() first" in
    // production (the raw DuckDB driver has no built-in operation buffering the way
    // Mongoose gives Mongo for free).
    const countPromise = duckdbStore.countTotal('debug_session.rrweb_events', { debugSessionId: 'race-check' })

    await expect(countPromise).resolves.toEqual(expect.any(Number))
    await connectPromise
    expect(await duckdbStore.connected()).toBe(true)
  })

  it('self-heals: a query issued after a prior connect() attempt already settled (no in-flight promise) still succeeds instead of staying permanently disconnected', async () => {
    await duckdbStore.disconnect()

    // No connect() call at all here - simulates the real production failure mode: the
    // one-time app-startup Store.connect() call already ran to completion (success or
    // failure) and cleared its in-flight promise, so a later caller (e.g. the Kafka
    // consumer, long after startup) has nothing to "wait out". It must trigger its own
    // reconnect rather than immediately throwing "Not connected".
    const count = await duckdbStore.countTotal('debug_session.rrweb_events', { debugSessionId: 'self-heal-check' })

    expect(count).toEqual(expect.any(Number))
    expect(await duckdbStore.connected()).toBe(true)
  })
})
