import redis, { type StreamConsumer } from '@multiplayer/redis'
import logger from '@multiplayer/logger'
import {
  BranchDeletedMessage,
  CollaborationEventType,
  CommentCreatedMessage,
  EntityCommitMessage,
  EntityCreatedMessage,
  EntityDeletedMessage,
  EntityUpdatedMessage,
  ThreadCreatedMessage,
} from '@multiplayer/types'
import { YjsEntitiesSocketIO } from './yjs/yjs-entities-socket-io'
import { ProjectNamespaceHandler } from './handlers/project.handlers'
import {
  EVENT_PUSH_MAX_AGE_MS,
  REDIS_EVENT_STREAM_GROUP,
  REDIS_EVENT_STREAM_KEY,
} from './config'

// What these put in front of users is state as of the event, which the clients take as
// current. The others (deletes) say the same thing however late they arrive.
const PUSHES_OF_STATE: CollaborationEventType[] = [
  CollaborationEventType.ENTITY_CREATE,
  CollaborationEventType.ENTITY_UPDATE,
  CollaborationEventType.ENTITY_COMMIT_CREATED,
  CollaborationEventType.THREAD_CREATE,
  CollaborationEventType.COMMENT_CREATE,
]

export class EventConsumer {
  private yjsIOs: YjsEntitiesSocketIO
  private projectIO: ProjectNamespaceHandler
  private consumer?: StreamConsumer
  constructor(yjsIOs: YjsEntitiesSocketIO, projectIO: ProjectNamespaceHandler) {
    this.yjsIOs = yjsIOs
    this.projectIO = projectIO
  }

  // `late`: the event is older than EVENT_PUSH_MAX_AGE_MS (this service was down or behind,
  // or the replica that had the event died), so its state is not pushed to the clients
  async processEventMessage(type: CollaborationEventType, data: any, late = false) {
    if (type === CollaborationEventType.ENTITY_COMMIT_CREATED) {
      const { entityId, branchId, projectId, isDefaultBranch, entityCommit } = data as EntityCommitMessage
      if (!late) {
        this.projectIO.onEntityCommit({ entityId, branchId, projectId, entityCommit })
      }
      if (isDefaultBranch) {
        //todo
        await this.yjsIOs.refreshDependentDocs(entityId, branchId, projectId)
      }
      return
    }
    if (late && PUSHES_OF_STATE.includes(type)) {
      return
    }
    if (type === CollaborationEventType.ENTITY_CREATE) {
      this.projectIO.onEntityCreated(data as EntityCreatedMessage)
      return
    }
    if (type === CollaborationEventType.BRANCH_DELETE) {
      this.projectIO.onBranchDelete(data as BranchDeletedMessage)
      return
    }
    if (type === CollaborationEventType.ENTITY_DELETE) {
      this.yjsIOs.destroyEntity(data as EntityDeletedMessage)
      this.projectIO.onEntityDelete(data as EntityDeletedMessage)
      return
    }
    if (type === CollaborationEventType.ENTITY_UPDATE) {
      const message = data as EntityUpdatedMessage
      this.projectIO.onEntityUpdate(message)
      this.yjsIOs.onEntityUpdate(message)
      return
    }
    if (type === CollaborationEventType.THREAD_CREATE) {
      const message = data as ThreadCreatedMessage
      this.projectIO.onThreadCreated(message)
      return
    }
    if (type === CollaborationEventType.COMMENT_CREATE) {
      const message = data as CommentCreatedMessage
      this.projectIO.onCommentCreated(message)
      return
    }
  }

  async stop() {
    await this.consumer?.stop()
  }

  // One replica handles an event: what it emits reaches the sockets of every replica through
  // the socket.io redis adapter
  start() {
    this.consumer = redis.consumeStream<{ type: string, variables: unknown }>({
      key: REDIS_EVENT_STREAM_KEY,
      group: REDIS_EVENT_STREAM_GROUP,
      concurrency: 10,
      handler: async (message, { id, ageMs }) => {
        if (
          !message.type
          || !CollaborationEventType[message.type]
        ) {
          logger.debug('Unknown event type', message.type)
          return
        }

        const late = ageMs > EVENT_PUSH_MAX_AGE_MS

        if (late) {
          logger.info({ id, type: message.type, ageMs }, 'Event is too old to push to the clients')
        }

        await this.processEventMessage(
          CollaborationEventType[message.type],
          message.variables,
          late,
        )
      },
    })
  }
}
