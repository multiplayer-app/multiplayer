import AMQP from '@multiplayer/amqp'
import {
  EntityType,
} from '@multiplayer/types'
import {
  AMQP_EVENT_QUEUE,
  AMQP_RADAR_EVENT_QUEUE,
} from './config'
import { eventListener } from './worker'
import { InternalCollaborationService } from './services'

export const init = async () => {
  await AMQP.connect()

  await AMQP.bindQueue(
    AMQP_RADAR_EVENT_QUEUE,
    AMQP_EVENT_QUEUE,
    { durable: true },
  )

  await AMQP.listen(
    AMQP_RADAR_EVENT_QUEUE,
    async (message: {
      type: string
      variables: unknown
    }) => {
      await eventListener(message)
    },
    {
      durable: true,
      prefetch: 3,
    },
  )
}

export const shareEntityUpdate = async (params: {
  workspaceId: string,
  projectId: string,
  entityId: string,
  update: Uint8Array,
  branchId: string,
  entityType: EntityType,
  workspaceUserId?: string,
}): Promise<void> => {
  const collaborationService = new InternalCollaborationService()
  await collaborationService.updateEntityState({
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    branchId: params.branchId,
    entityId: params.entityId,
    state: Object.values(params.update),
    workspaceUserId: params.workspaceUserId as string,
    entityType: params.entityType,
  })
}
