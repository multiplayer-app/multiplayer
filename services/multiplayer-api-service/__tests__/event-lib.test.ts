import { ObjectId } from 'mongodb'
import redis from '@multiplayer/redis'
import { CollaborationEventType } from '@multiplayer/types'
import * as EventLib from '../src/lib/event.lib'
import { REDIS_EVENT_STREAM_KEY } from '../src/config'

// The suites that run beside this one publish to the stream of the service
jest.mock('../src/config', () => ({
  ...jest.requireActual('../src/config'),
  REDIS_EVENT_STREAM_KEY: 'multiplayer:events:event-lib-test',
}))

describe('EventLib', () => {
  let client: Awaited<ReturnType<typeof redis.connect>>

  // What the consumers of the stream get, in order
  const published = async (): Promise<{ type: string, variables: any }[]> =>
    (await client.xRange(REDIS_EVENT_STREAM_KEY, '-', '+'))
      .map(({ message }) => JSON.parse(message.data))

  beforeAll(async () => {
    client = await redis.connect()
  })

  beforeEach(async () => {
    await client.del(REDIS_EVENT_STREAM_KEY)
  })

  afterAll(async () => {
    await client.del(REDIS_EVENT_STREAM_KEY)
    await redis.disconnect()
  })

  test('publishes each kind of event under its type, with what it was given', async () => {
    const id = () => new ObjectId().toString()
    const entity: any = { entityId: id(), project: id(), projectBranch: id(), type: 'platform', key: 'entity' }
    const entityCommit: any = { _id: id(), entity: entity.entityId, changeType: 'create' }
    const thread: any = { _id: id(), project: id() }
    const comment: any = { _id: id(), thread: thread._id, text: 'comment' }
    const ids = { workspaceId: id(), projectId: id(), branchId: id() }

    const events: [CollaborationEventType, (params: any) => Promise<void>, any][] = [
      [CollaborationEventType.THREAD_CREATE, EventLib.notifyOnThreadCreate, { thread, comment }],
      [CollaborationEventType.COMMENT_CREATE, EventLib.notifyOnCommentCreate, { thread, comment }],
      [CollaborationEventType.ENTITY_CREATE, EventLib.notifyOnEntityCreate, { entity, entityCommit, isDefaultBranch: true }],
      [
        CollaborationEventType.ENTITY_UPDATE,
        EventLib.notifyOnEntityUpdate,
        { entity, entityUpdatedAt: new Date().toISOString(), isDefaultBranch: false, branchId: ids.branchId },
      ],
      [
        CollaborationEventType.ENTITY_DELETE,
        EventLib.notifyOnEntityDelete,
        { ...ids, entityId: entity.entityId, isDefaultBranch: true, entity },
      ],
      [CollaborationEventType.BRANCH_DELETE, EventLib.notifyOnBranchDelete, ids],
      [
        CollaborationEventType.PROJECT_LINK_DELETE,
        EventLib.notifyOnProjectLinkDelete,
        { ...ids, projectLinkId: id(), isDefaultBranch: true },
      ],
    ]

    for (const [, notify, params] of events) {
      await notify(params)
    }

    expect(await published()).toEqual(events.map(([type, , variables]) => ({ type, variables })))
  })

  test('publishes an event per entity of a commit, without the other entities in each', async () => {
    const workspace = new ObjectId()
    const project = new ObjectId()
    const projectBranch = new ObjectId()
    const entityCommits: any[] = [...Array(20).keys()].map(n => ({
      _id: new ObjectId(),
      workspace,
      project,
      projectBranch,
      changeType: 'update',
      meta: { entityName: `entity-${n}` },
      entity: { entityId: new ObjectId(), type: 'platform', key: `entity-${n}`, metadata: { text: 'x'.repeat(1000) } },
    }))
    // As CommitLib.createCommit returns it: with its entity commits and their entities
    const commit: any = { _id: new ObjectId(), message: 'message', label: 'label', entityCommits }

    await EventLib.notifyOnCommit({ commit, entityCommits, isDefaultBranch: true })

    const events = await published()
    const commitIds = entityCommits.map(({ _id }) => _id.toString())

    expect(events).toHaveLength(20)
    expect(events.map(({ type }) => type)).toEqual(Array(20).fill(CollaborationEventType.ENTITY_COMMIT_CREATED))
    expect(events.map(({ variables }) => variables.entityCommit._id).sort()).toEqual([...commitIds].sort())

    for (const { variables } of events) {
      expect(variables).toMatchObject({
        workspaceId: workspace.toString(),
        projectId: project.toString(),
        branchId: projectBranch.toString(),
        isDefaultBranch: true,
        commit: { _id: commit._id.toString(), message: 'message', label: 'label', entityCommits: commitIds },
        entityCommit: { commit: { _id: commit._id.toString(), entityCommits: commitIds } },
      })
      expect(variables.entityId).toBe(variables.entity.entityId)
      expect(variables.entityCommit.meta.entityName).toBe(variables.entity.key)
      // Its own entity twice, and not the other 19
      expect(JSON.stringify(variables).length).toBeLessThan(6000)
    }

    // The caller goes on to use the commit as it was
    expect(commit.entityCommits).toBe(entityCommits)
  })

  test('does not fail its caller when an event cannot be published', async () => {
    const circular: any = { entityId: 'entity' }
    circular.self = circular

    await expect(EventLib.notifyOnEntityUpdate(circular)).resolves.toBeUndefined()
    expect(await published()).toEqual([])
  })
})
