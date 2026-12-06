import { NotFoundError } from 'restify-errors'
import { IntegrationModel } from '@multiplayer/models'
import logger from '@multiplayer/logger'
import NodeCache from 'node-cache'
import {
  IIntegration,
} from '@multiplayer/types'
import { OtelIntegrationStatusCache } from '../cache'
import { OtelIntegrationStatusType } from '../types/otel-integration-status.type'
import { IntegrationCache } from '../cache'
import {
  REDIS_OTEL_INTEGRATION_STATUS_TTL,
} from '../config'


// Integrations already marked in Redis, per flag: every message marks its integration, and after
// the first time that is two Redis round trips for nothing. The status is a liveness signal that
// expires, so it is still refreshed several times per TTL while data keeps coming.
const markedOtelIntegrationStatus = new NodeCache({
  stdTTL: Math.max(1, Math.floor(REDIS_OTEL_INTEGRATION_STATUS_TTL / 3)),
})

export const upsertOtelIntegrationStatus = async (
  integrationId: string,
  status: OtelIntegrationStatusType,
): Promise<void> => {
  const flags = (Object.keys(status) as (keyof OtelIntegrationStatusType)[]).filter(flag => status[flag])
  if (flags.length && flags.every(flag => markedOtelIntegrationStatus.get(`${integrationId}:${flag}`))) {
    return
  }

  const existingStatus = await OtelIntegrationStatusCache.get(integrationId)

  const _status: OtelIntegrationStatusType = {
    otelLogs: existingStatus?.otelLogs || status?.otelLogs || false,
    otelSpans: existingStatus?.otelSpans || status?.otelSpans || false,
    rrwebEvents: existingStatus?.rrwebEvents || status?.rrwebEvents || false,
  }

  await OtelIntegrationStatusCache.set(integrationId, _status)

  for (const flag of flags) {
    markedOtelIntegrationStatus.set(`${integrationId}:${flag}`, true)
  }
}

export const getIntegrationById = async (integrationId: string): Promise<IIntegration> => {
  const cachedIntegration = IntegrationCache.get(integrationId)

  if (cachedIntegration) {
    return cachedIntegration as IIntegration
  }

  const integration = await IntegrationModel.findIntegrationById(integrationId)

  if (!integration) {
    throw new NotFoundError(`Integration with id ${integrationId} not found`)
  }

  const integrationObject = integration.toObject() as any as IIntegration

  IntegrationCache.set(integrationId, integrationObject)

  return integrationObject
}
