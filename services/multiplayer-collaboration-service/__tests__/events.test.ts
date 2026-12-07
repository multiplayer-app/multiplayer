import { CollaborationEventType } from '@multiplayer/types'
import { EventConsumer } from '../src/events'

describe('EventConsumer', () => {
  const calls: string[] = []
  const record = (name: string) => (...args: unknown[]) => {
    calls.push(name)

    return args
  }
  const yjsIOs: any = {
    refreshDependentDocs: record('yjs.refreshDependentDocs'),
    destroyEntity: record('yjs.destroyEntity'),
    onEntityUpdate: record('yjs.onEntityUpdate'),
  }
  const projectIO: any = {
    onEntityCommit: record('project.onEntityCommit'),
    onEntityCreated: record('project.onEntityCreated'),
    onBranchDelete: record('project.onBranchDelete'),
    onEntityDelete: record('project.onEntityDelete'),
    onEntityUpdate: record('project.onEntityUpdate'),
    onThreadCreated: record('project.onThreadCreated'),
    onCommentCreated: record('project.onCommentCreated'),
  }
  const consumer = new EventConsumer(yjsIOs, projectIO)

  const handled = async (type: CollaborationEventType, data: unknown, late?: boolean) => {
    calls.length = 0
    await consumer.processEventMessage(type, data, late)

    return [...calls]
  }

  const commit = { entityId: 'entity', branchId: 'branch', projectId: 'project', isDefaultBranch: true, entityCommit: {} }

  test('pushes an event that is on time', async () => {
    expect(await handled(CollaborationEventType.ENTITY_COMMIT_CREATED, commit))
      .toEqual(['project.onEntityCommit', 'yjs.refreshDependentDocs'])
    expect(await handled(CollaborationEventType.ENTITY_CREATE, {})).toEqual(['project.onEntityCreated'])
    expect(await handled(CollaborationEventType.ENTITY_UPDATE, {}))
      .toEqual(['project.onEntityUpdate', 'yjs.onEntityUpdate'])
    expect(await handled(CollaborationEventType.THREAD_CREATE, {})).toEqual(['project.onThreadCreated'])
    expect(await handled(CollaborationEventType.COMMENT_CREATE, {})).toEqual(['project.onCommentCreated'])
    expect(await handled(CollaborationEventType.ENTITY_DELETE, {}))
      .toEqual(['yjs.destroyEntity', 'project.onEntityDelete'])
    expect(await handled(CollaborationEventType.BRANCH_DELETE, {})).toEqual(['project.onBranchDelete'])
  })

  test('does not push the state of a late event to the clients', async () => {
    expect(await handled(CollaborationEventType.ENTITY_CREATE, {}, true)).toEqual([])
    expect(await handled(CollaborationEventType.ENTITY_UPDATE, {}, true)).toEqual([])
    expect(await handled(CollaborationEventType.THREAD_CREATE, {}, true)).toEqual([])
    expect(await handled(CollaborationEventType.COMMENT_CREATE, {}, true)).toEqual([])
  })

  test('still drops the docs that depend on a late commit, and still applies late deletes', async () => {
    expect(await handled(CollaborationEventType.ENTITY_COMMIT_CREATED, commit, true))
      .toEqual(['yjs.refreshDependentDocs'])
    expect(await handled(CollaborationEventType.ENTITY_DELETE, {}, true))
      .toEqual(['yjs.destroyEntity', 'project.onEntityDelete'])
    expect(await handled(CollaborationEventType.BRANCH_DELETE, {}, true)).toEqual(['project.onBranchDelete'])
  })
})
