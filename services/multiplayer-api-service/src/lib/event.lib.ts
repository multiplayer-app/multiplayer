import {
  BranchDeletedMessage,
  CollaborationEventType,
  CommentCreatedMessage,
  EntityCommitMessage,
  EntityCreatedMessage,
  EntityDeletedMessage,
  EntityUpdatedMessage,
  IEntity,
  ThreadCreatedMessage,
  ProjectLinkDeletedMessage,
  ICommit,
  IEntityCommit,
} from '@multiplayer/types'
import redis from '@multiplayer/redis'
import logger from '@multiplayer/logger'
import {
  IEntityCommitDocument,
} from '@multiplayer/models'
import { REDIS_EVENT_STREAM_KEY } from '../config'

// Events for the collaboration and radar services, which each read them from the stream as
// a consumer group. A change is already stored by the time its event is published, so a failure
// to publish is logged, not thrown.
const publish = async (type: CollaborationEventType, variables: unknown): Promise<void> => {
  try {
    await redis.publishToStream(REDIS_EVENT_STREAM_KEY, { type, variables })
  } catch (err) {
    logger.error({ err, type }, 'Cannot publish event')
  }
}

export const notifyOnThreadCreate = (params: ThreadCreatedMessage) =>
  publish(CollaborationEventType.THREAD_CREATE, params)

export const notifyOnCommentCreate = (params: CommentCreatedMessage) =>
  publish(CollaborationEventType.COMMENT_CREATE, params)

export const notifyOnEntityCreate = (params: EntityCreatedMessage) =>
  publish(CollaborationEventType.ENTITY_CREATE, params)

export const notifyOnEntityUpdate = (params: EntityUpdatedMessage) =>
  publish(CollaborationEventType.ENTITY_UPDATE, params)

export const notifyOnEntityDelete = (params: EntityDeletedMessage) =>
  publish(CollaborationEventType.ENTITY_DELETE, params)

export const notifyOnBranchDelete = (params: BranchDeletedMessage) =>
  publish(CollaborationEventType.BRANCH_DELETE, params)

export const notifyOnProjectLinkDelete = (params: ProjectLinkDeletedMessage) =>
  publish(CollaborationEventType.PROJECT_LINK_DELETE, params)

export async function notifyOnCommit(params: {
  entityCommits: IEntityCommitDocument[],
  commit: ICommit,
  isDefaultBranch: boolean,
}) {
  try {
    // The commit comes with its entity commits and their entities loaded. Each event carries
    // the commit, and there is an event per entity commit: left as it is, a commit of N
    // entities would publish N events of N entities each. Nothing reads them from an event.
    const commit = {
      ...params.commit,
      entityCommits: params.commit.entityCommits
        ?.map((entityCommit: any) => entityCommit?._id || entityCommit),
    } as ICommit

    await Promise.all(params.entityCommits.map((entityCommit) => {
      const entity = entityCommit.entity as any as IEntity

      const variables: EntityCommitMessage = {
        workspaceId: entityCommit.workspace.toString(),
        projectId: entityCommit.project.toString(),
        branchId: entityCommit.projectBranch.toString(),
        entityId: entity.entityId.toString(),
        isDefaultBranch: params.isDefaultBranch,
        entity,
        commit,
        entityCommit: {
          ...entityCommit?.toJSON ? entityCommit.toJSON() : entityCommit as unknown as IEntityCommit,
          commit,
        },
      }

      return publish(CollaborationEventType.ENTITY_COMMIT_CREATED, variables)
    }))
  } catch (err) {
    logger.error(err, 'Cannot publish ENTITY_COMMIT_CREATED events')
  }
}
