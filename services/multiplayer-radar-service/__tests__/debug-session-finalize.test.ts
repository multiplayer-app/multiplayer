// A session is finalized (stopped if it still runs, then its data moved to S3) when its
// `finalizeAt` passes. The deadline is a field on the session and one replica acts on it, so
// none of this depends on Redis key-expired events, a queue, or a timer that a restart loses.
jest.mock('../src/store/leader-election', () => ({
  isLeader: jest.fn().mockReturnValue(true),
  getState: jest.fn().mockReturnValue('leader'),
}))

jest.mock('../src/websocket', () => ({
  debugSessionNamespaceHandler: { emitMessageToRoom: jest.fn() },
  debugSessionAgentNamespaceHandler: { emitMessageToRoom: jest.fn() },
}))

import mongo, { ObjectId } from '@multiplayer/mongo'
import redis from '@multiplayer/redis'
import { DebugSessionModel } from '@multiplayer/models'
import { DebugSessionCreationReasonType } from '@multiplayer/types'
import { SessionType } from '@multiplayer-app/session-recorder-node'
import { duckdbStore } from '../src/store/duckdb/duckdb.store'
import * as StoreLeaderElection from '../src/store/leader-election'
import { DebugSessionService } from '../src/services'
import { DebugSessionHelper } from '../src/helpers'
import { finalizeDueDebugSessions, stopFinalizingDebugSessions } from '../src/worker/debug-session.worker'
import {
  DEBUG_SESSION_FINALIZE_GRACE_SECONDS,
  DEBUG_SESSION_FINALIZE_LEASE_SECONDS,
  DEBUG_SESSION_FINALIZE_MAX_ATTEMPTS,
  DEBUG_SESSION_MAX_DURATION_SECONDS,
} from '../src/config'

const WORKSPACE_ID = new ObjectId()
const PROJECT_ID = new ObjectId()
const MINUTE = 60 * 1000

let sessionNumber = 0
const createSession = (overrides: Record<string, any> = {}) => DebugSessionModel.createDebugSession({
  name: `session ${sessionNumber += 1}`,
  sessionType: SessionType.MANUAL,
  workspace: WORKSPACE_ID,
  project: PROJECT_ID,
  startedAt: new Date(),
  ...overrides,
})

const load = (id: unknown) => DebugSessionModel
  .findOne({ _id: id } as any)
  .select('+finalizeAt +finalizeAttempts')
  .lean() as Promise<any>

const secondsFromNow = (date: Date) => (new Date(date).getTime() - Date.now()) / 1000

beforeAll(async () => {
  await mongo.connect()
  await redis.connect()
  await duckdbStore.connect()
  await DebugSessionModel.syncIndexes()
})

afterAll(async () => {
  await DebugSessionModel.deleteMany({ workspace: WORKSPACE_ID } as any)
  await duckdbStore.disconnect()
  await redis.disconnect()
  await mongo.disconnect()
})

afterEach(async () => {
  jest.restoreAllMocks()
  jest.mocked(StoreLeaderElection.isLeader).mockReturnValue(true)
  // Nothing of one test is left due for the next
  await DebugSessionModel.updateMany({ workspace: WORKSPACE_ID } as any, { $unset: { finalizeAt: '' } })
})

describe('a session whose deadline passed', () => {
  it('is stopped and its data moved to S3, once', async () => {
    const running = await createSession({ finalizeAt: new Date(Date.now() - 1000) })

    expect(await finalizeDueDebugSessions()).toBeGreaterThanOrEqual(1)

    const finalized = await load(running._id)
    expect(finalized.stoppedAt).toBeInstanceOf(Date)
    expect(finalized.finishedS3Transfer).toBe(true)
    expect(finalized.s3Files.length).toBeGreaterThan(0)
    expect(finalized.finalizeAt).toBeUndefined()
    expect(finalized.finalizeAttempts).toBeUndefined()

    const filesAfterFirstRun = finalized.s3Files.length
    await finalizeDueDebugSessions()
    expect((await load(running._id)).s3Files).toHaveLength(filesAfterFirstRun)
  })

  it('keeps its stop time when it was stopped before', async () => {
    const stoppedAt = new Date(Date.now() - 5 * MINUTE)
    const stopped = await createSession({ stoppedAt, finalizeAt: new Date(Date.now() - 1000) })

    await finalizeDueDebugSessions()

    const finalized = await load(stopped._id)
    expect(finalized.stoppedAt).toEqual(stoppedAt)
    expect(finalized.finishedS3Transfer).toBe(true)
  })

  it('is left alone until then', async () => {
    const running = await createSession({ finalizeAt: new Date(Date.now() + MINUTE) })

    await finalizeDueDebugSessions()

    const untouched = await load(running._id)
    expect(untouched.stoppedAt).toBeUndefined()
    expect(untouched.finishedS3Transfer).not.toBe(true)
    expect(untouched.finalizeAt).toBeInstanceOf(Date)
  })

  it('is left to the replica that holds the session data', async () => {
    jest.mocked(StoreLeaderElection.isLeader).mockReturnValue(false)
    const running = await createSession({ finalizeAt: new Date(Date.now() - 1000) })

    expect(await finalizeDueDebugSessions()).toBe(0)
    expect((await load(running._id)).stoppedAt).toBeUndefined()
  })

  it('is not moved again when its data is in S3 already (the copy made at shutdown)', async () => {
    const move = jest.spyOn(DebugSessionService, 'moveDebugSessionDataFromChToS3')
    const copied = await createSession({
      stoppedAt: new Date(),
      finishedS3Transfer: true,
      finalizeAt: new Date(Date.now() - 1000),
    })

    await finalizeDueDebugSessions()

    expect(move).not.toHaveBeenCalled()
    expect((await load(copied._id)).finalizeAt).toBeUndefined()
  })

  it('is taken by one replica only', async () => {
    const sessions = await Promise.all(Array.from({ length: 12 }, () => createSession({
      finalizeAt: new Date(Date.now() - 1000),
    })))
    const leaseUntil = new Date(Date.now() + MINUTE)

    // Two replicas, each taking as fast as it can
    const taken = (await Promise.all(Array.from({ length: 24 }, () => DebugSessionModel.claimDueForFinalization(leaseUntil))))
      .filter(Boolean)
      .map(session => session!._id.toString())

    expect(taken.sort()).toEqual(sessions.map(session => session._id.toString()).sort())
  })
})

describe('a session whose data could not be moved', () => {
  it('is tried again after the lease, not on the next tick', async () => {
    jest.spyOn(DebugSessionService, 'moveDebugSessionDataFromChToS3').mockResolvedValue(undefined)
    const session = await createSession({ stoppedAt: new Date(), finalizeAt: new Date(Date.now() - 1000) })

    await finalizeDueDebugSessions()

    const pending = await load(session._id)
    expect(pending.finishedS3Transfer).not.toBe(true)
    expect(pending.finalizeAttempts).toBe(1)
    expect(secondsFromNow(pending.finalizeAt)).toBeGreaterThan(DEBUG_SESSION_FINALIZE_LEASE_SECONDS - 10)

    expect(await finalizeDueDebugSessions()).toBe(0)
  })

  it('keeps none of the files of the failed attempt, so that the retry lists the data once', async () => {
    const moveTable = jest.spyOn(DebugSessionHelper, 'moveTableToS3')
    // Logs go through, spans fail
    moveTable.mockImplementationOnce(async () => undefined as any)
    moveTable.mockRejectedValueOnce(new Error('S3 is down'))
    const session = await createSession({ stoppedAt: new Date(), finalizeAt: new Date(Date.now() - 1000) })

    await finalizeDueDebugSessions()

    const failed = await load(session._id)
    expect(failed.s3Files || []).toHaveLength(0)
    expect(failed.finishedS3Transfer).not.toBe(true)

    moveTable.mockRestore()
    await DebugSessionModel.updateOne({ _id: session._id } as any, { $set: { finalizeAt: new Date(Date.now() - 1000) } })
    await finalizeDueDebugSessions()

    const moved = await load(session._id)
    expect(moved.finishedS3Transfer).toBe(true)
    expect(moved.s3Files.map((file: any) => file.dataType).sort()).toEqual(
      [...new Set(moved.s3Files.map((file: any) => file.dataType))].sort(),
    )
  })

  it('is tried again when the attempt threw', async () => {
    jest.spyOn(DebugSessionService, 'stopDebugSessionById').mockRejectedValue(new Error('store is down'))
    const session = await createSession({ finalizeAt: new Date(Date.now() - 1000) })

    await expect(finalizeDueDebugSessions()).resolves.toBe(1)

    const pending = await load(session._id)
    expect(pending.finalizeAttempts).toBe(1)
    expect(pending.finalizeAt).toBeInstanceOf(Date)
  })

  it('is given up after the maximum number of attempts, for good', async () => {
    const move = jest.spyOn(DebugSessionService, 'moveDebugSessionDataFromChToS3').mockResolvedValue(undefined)
    const session = await createSession({ stoppedAt: new Date(), finalizeAt: new Date(Date.now() - 1000) })
    await DebugSessionModel.updateOne(
      { _id: session._id } as any,
      { $set: { finalizeAttempts: DEBUG_SESSION_FINALIZE_MAX_ATTEMPTS } },
    )

    await finalizeDueDebugSessions()

    expect(move).not.toHaveBeenCalled()
    const givenUp = await load(session._id)
    expect(givenUp.finalizeAt).toBeUndefined()

    // Not scheduled again as a session that has no deadline
    await DebugSessionModel.adoptUnscheduledForFinalization(new Date(Date.now() - MINUTE), new Date())
    expect((await load(session._id)).finalizeAt).toBeUndefined()
  })
})

describe('a session with no deadline', () => {
  const insertCreatedAt = async (createdAt: Date) => {
    const _id = ObjectId.createFromTime(Math.floor(createdAt.getTime() / 1000))
    await DebugSessionModel.collection.insertOne({
      _id,
      shortId: _id.toString().slice(8),
      sessionType: SessionType.MANUAL,
      workspace: WORKSPACE_ID,
      project: PROJECT_ID,
      startedAt: createdAt,
      createdAt,
    } as any)

    return _id
  }

  it('gets one once it is past the maximum duration, not before', async () => {
    const now = Date.now()
    const old = await insertCreatedAt(new Date(now - DEBUG_SESSION_MAX_DURATION_SECONDS * 1000 - 5 * MINUTE))
    const recent = await insertCreatedAt(new Date(now - MINUTE))

    const adopted = await DebugSessionModel.adoptUnscheduledForFinalization(
      new Date(now - 24 * 60 * MINUTE),
      new Date(now - DEBUG_SESSION_MAX_DURATION_SECONDS * 1000),
    )

    expect(adopted).toBeGreaterThanOrEqual(1)
    expect((await load(old)).finalizeAt).toBeInstanceOf(Date)
    expect((await load(recent)).finalizeAt).toBeUndefined()
  })

  it('is not scheduled when its data is in S3 already', async () => {
    const now = Date.now()
    const transferred = await insertCreatedAt(new Date(now - 60 * MINUTE))
    await DebugSessionModel.updateOne({ _id: transferred } as any, { $set: { finishedS3Transfer: true } })

    await DebugSessionModel.adoptUnscheduledForFinalization(new Date(now - 24 * 60 * MINUTE), new Date(now))

    expect((await load(transferred)).finalizeAt).toBeUndefined()
  })
})

describe('the deadline', () => {
  it('of a session its user stops moves to the grace period, from the maximum duration', async () => {
    const running = await createSession({
      finalizeAt: DebugSessionService.getFinalizeAt(DEBUG_SESSION_MAX_DURATION_SECONDS),
    })

    await DebugSessionService.stopDebugSessionById(running._id.toString(), {})

    const stopped = await load(running._id)
    expect(stopped.stoppedAt).toBeInstanceOf(Date)
    expect(secondsFromNow(stopped.finalizeAt)).toBeLessThanOrEqual(DEBUG_SESSION_FINALIZE_GRACE_SECONDS)
    expect(secondsFromNow(stopped.finalizeAt)).toBeGreaterThan(DEBUG_SESSION_FINALIZE_GRACE_SECONDS - 10)
  })

  it('is set when a manual session starts, at its maximum duration', async () => {
    const started = await DebugSessionService.createManualDebugSession(WORKSPACE_ID, PROJECT_ID, { name: 'manual' })

    const session = await load((started as any)._id)
    expect(session.creationReason).toBe(DebugSessionCreationReasonType.MANUAL)
    expect(secondsFromNow(session.finalizeAt)).toBeGreaterThan(DEBUG_SESSION_MAX_DURATION_SECONDS - 10)
    expect(secondsFromNow(session.finalizeAt)).toBeLessThanOrEqual(DEBUG_SESSION_MAX_DURATION_SECONDS)
  })

  it('does not make a session created twice two sessions', async () => {
    const payload = { name: 'same', shortId: 'same-short-id', startedAt: new Date(0) }

    const first = await createSession({ ...payload, finalizeAt: new Date(Date.now() + MINUTE) })
    const second = await createSession({ ...payload, finalizeAt: new Date(Date.now() + 2 * MINUTE) })

    expect(second._id.toString()).toBe(first._id.toString())
  })

  it('is not part of what the API returns', async () => {
    const session = await createSession({ finalizeAt: new Date(Date.now() + MINUTE) })

    const found = await DebugSessionModel.findDebugSessionById(session._id)

    expect(found?.toObject()).not.toHaveProperty('finalizeAt')
    expect(session.toObject()).not.toHaveProperty('finalizeAt')
  })
})
// Last: once stopped, the finalizer of this process takes no more sessions
describe('a shutdown', () => {
  it('waits for the session being finalized, up to its timeout, and takes none after', async () => {
    let release = () => {}
    jest.spyOn(DebugSessionService, 'moveDebugSessionDataFromChToS3')
      .mockImplementation(() => new Promise<void>(resolve => { release = resolve }))
    const first = await createSession({ stoppedAt: new Date(), finalizeAt: new Date(Date.now() - 2000) })
    const sweep = finalizeDueDebugSessions()
    await new Promise(resolve => setTimeout(resolve, 300))

    // The move hangs: the shutdown goes on after the timeout
    await stopFinalizingDebugSessions(50)
    expect((await load(first._id)).finalizeAttempts).toBe(1)

    let stopped = false
    const stopping = stopFinalizingDebugSessions().then(() => { stopped = true })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(stopped).toBe(false)

    release()
    await stopping
    await sweep
    expect(stopped).toBe(true)

    const late = await createSession({ stoppedAt: new Date(), finalizeAt: new Date(Date.now() - 1000) })
    await finalizeDueDebugSessions()
    expect((await load(late._id)).finalizeAttempts).toBeUndefined()
    expect((await load(first._id)).finalizeAttempts).toBe(1)
  })
})
