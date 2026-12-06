import crypto from 'crypto'
import logger from '@multiplayer/logger'
import { removeDuplicatesByKey } from '@multiplayer/util-shared'
import {
  type IFlow,
  type OtelSpanCh,
  type HttpMethod,
  RadarDetectionSource,
  RadarDetectionType,
  RadarDetectionEndpointType,
} from '@multiplayer/types'
import {
  SEMATTRS_HTTP_METHOD,
  SEMATTRS_HTTP_ROUTE,
} from '@opentelemetry/semantic-conventions'
import { slugifyString } from '@multiplayer/util-shared'
import {
  FlowModel,
  FlowMetadataModel,
} from '@multiplayer/models'
import {
  FlowsLib,
  RadarDetectionLib,
} from '../libs'
import { FlowCache } from '../cache'
import { ESpanKind, ICachedFlow } from '../types'
import {
  replaceIdInString,
} from '../helpers'
import * as OtelSpanParser from '../util/otel-span-parser.util'
import * as RadarDetectionService from './radar-detection.service'
import { FLOW_QUIET_PERIOD_MS } from '../config'

export const createFlow = async (flow: IFlow) => {
  await FlowModel.upsertFlow(flow)

  logger.debug('Upserted flow to mongo')
}

export const getFlowById = async (id: string): Promise<IFlow | undefined> => {
  const flow = await FlowModel.findFlowById(id)

  return flow?.toObject() as IFlow | undefined
}

export const deleteFlowById = async (
  id: string,
): Promise<void> => {
  await FlowModel.deleteFlowById(id)
}

export const deleteFlows = async (
  filter: {
    workspaceId: string,
    projectId: string,
    id?: string[]
  },
): Promise<void> => {
  const { id, ..._filter } = filter

  const conditions: Record<string, unknown> = _filter

  if (id?.length) {
    conditions.id = { $in: id }
  }

  await FlowModel.deleteFlows(conditions)
}

export const saveTemporaryFlowData = async (
  workspaceId: string,
  projectId: string,
  spans: OtelSpanCh[],
): Promise<void> => {
  if (!spans.length) {
    return
  }

  const traceId = spans[0].TraceId
  const rootSpan = spans.find(({ ParentSpanId }) => !ParentSpanId)

  // A flow is built once per endpoint. The request's first span names the endpoint: when it
  // has a flow, the trace is done with here, and its other batches are not kept either.
  if (rootSpan) {
    const endpoint = replaceIdInString(rootSpan?.SpanAttributes?.[SEMATTRS_HTTP_ROUTE])
    const method = rootSpan?.SpanAttributes?.[SEMATTRS_HTTP_METHOD]

    if (endpoint && method) {
      const rootSpanId = getFlowRootSpanId({
        workspaceId,
        projectId,
        serviceName: rootSpan.ServiceName || '',
        httpEndpoint: endpoint,
        httpMethod: method,
      })

      if (await FlowMetadataModel.exists({ rootSpanId })) {
        await FlowCache.skip(workspaceId, projectId, traceId)
        return
      }
    }
  }

  const flow = FlowsLib.extractSequenceFromSpans(spans)

  if (!flow) {
    return
  }

  if (await FlowCache.append(workspaceId, projectId, traceId, flow)) {
    scheduleFlowBuild(workspaceId, projectId, traceId)
  }
}

// What identifies the flow of an endpoint, and it is the id of the endpoint's detection: the
// service as a slug, the route with its parameters in braces, the method in upper case.
// Both the check before a trace's spans are kept and the build go through here.
export const getFlowRootSpanId = ({
  workspaceId,
  projectId,
  serviceName,
  httpEndpoint,
  httpMethod,
}: {
  workspaceId: string
  projectId: string
  serviceName: string
  httpEndpoint: string
  httpMethod: string
}): string => RadarDetectionLib.getDetectionId({
  Sign: RadarDetectionSource.RADAR,
  workspaceId,
  projectId,
  type: RadarDetectionType.ENDPOINT,
  componentName: slugifyString(serviceName.toLowerCase()),
  endpointType: RadarDetectionEndpointType.HTTP,
  httpEndpoint: httpEndpoint.replace(/:([^/]*)/g, '{$1}'),
  httpMethod: httpMethod.toUpperCase() as HttpMethod,
  Timestamp: new Date(),
})

// The flow of a trace is built by a replica that received spans of it, once the trace is quiet.
// The timer only says when to ask: whether the trace is quiet, and which replica gets its
// spans, is decided in Redis (FlowCache.takeIfQuiet). A replica that stops takes its timers
// with it, and those traces build no flow: the next trace of the same endpoint does.

// Above this many traces waiting, new ones build no flow
const MAX_SCHEDULED_FLOW_BUILDS = 20_000
// Timers and Redis don't measure the quiet period on the same clock
const TIMER_SLACK_MS = 20

const scheduledFlowBuilds = new Map<string, NodeJS.Timeout>()
let lastFullWarningAt = 0

const scheduleFlowBuild = (
  workspaceId: string,
  projectId: string,
  traceId: string,
  delayMs = FLOW_QUIET_PERIOD_MS,
): void => {
  const key = `${workspaceId}:${projectId}:${traceId}`

  if (scheduledFlowBuilds.has(key)) {
    return
  }

  if (scheduledFlowBuilds.size >= MAX_SCHEDULED_FLOW_BUILDS) {
    if (Date.now() - lastFullWarningAt > 60 * 1000) {
      lastFullWarningAt = Date.now()
      logger.warn({ waiting: scheduledFlowBuilds.size }, '[FLOW] Too many traces waiting, building no flow for new ones')
    }

    return
  }

  const timer = setTimeout(() => {
    scheduledFlowBuilds.delete(key)
    void buildFlowIfQuiet(workspaceId, projectId, traceId)
  }, delayMs + TIMER_SLACK_MS)
  timer.unref()

  scheduledFlowBuilds.set(key, timer)
}

// Never rejects: it runs on a timer
export const buildFlowIfQuiet = async (
  workspaceId: string,
  projectId: string,
  traceId: string,
): Promise<void> => {
  try {
    const { batches, waitMs } = await FlowCache.takeIfQuiet(workspaceId, projectId, traceId)

    if (waitMs !== undefined) {
      // Spans arrived meanwhile, here or on another replica
      scheduleFlowBuild(workspaceId, projectId, traceId, waitMs)
      return
    }

    if (!batches.length) {
      return
    }

    await buildFlow(workspaceId, projectId, traceId, mergeFlowBatches(batches))
  } catch (error) {
    logger.error({ err: error, workspaceId, projectId, traceId }, '[FLOW] Failed to build flow of a trace')
  }
}

// The newest batch's attributes, or those of the newest batch that has them
const mergeFlowBatches = (batches: ICachedFlow[]): ICachedFlow => {
  const newestFirst = [...batches].reverse()

  return {
    ...newestFirst[0],
    entityPlatformId: newestFirst.find(({ entityPlatformId }) => entityPlatformId)?.entityPlatformId,
    environmentName: newestFirst.find(({ environmentName }) => environmentName)?.environmentName,
    sequence: newestFirst.flatMap(({ sequence }) => sequence),
  }
}

const buildFlow = async (
  workspaceId: string,
  projectId: string,
  traceId: string,
  flow: ICachedFlow,
): Promise<void> => {
  if (!FlowsLib.isSequenceValid(flow.sequence)) {
    logger.warn({
      traceId,
      workspaceId: flow.workspaceId,
      projectId: flow.projectId,
    }, '[FLOW] Invalid sequence')
    return
  }

  let sequence = FlowsLib.replaceSpanIds(
    FlowsLib.squashSpans(
      FlowsLib.sortSequence(JSON.parse(JSON.stringify(flow.sequence))),
    ),
  )

  if (!sequence.length || sequence.length <= 1) {
    return
  }

  if (
    sequence[0].kind === ESpanKind.SPAN_KIND_CLIENT
    && sequence[1].kind === ESpanKind.SPAN_KIND_SERVER
    && !sequence[0].httpEndpoint
    && sequence[1].httpEndpoint
    && sequence[0].httpMethod === sequence[1].httpMethod
  ) {
    sequence[0].httpEndpoint = sequence[1].httpEndpoint
    sequence[0].name = sequence[1].name
  }

  const httpEndpoint = sequence[0].httpEndpoint
  const httpMethod = sequence[0].httpMethod

  if (!httpEndpoint || !httpMethod) {
    return
  }


  const flowName = sequence[0].name
  sequence = FlowsLib.removeUnnecessaryFieldsFromSequence(sequence)

  if (!FlowsLib.isSuccessSequence(sequence)) {
    return
  }

  if (!FlowsLib.isSequenceValid(sequence)) {
    logger.warn({
      traceId,
      workspaceId: flow.workspaceId,
      projectId: flow.projectId,
    }, '[FLOW] Invalid sequence after removing internal spans')
    return
  }

  let serviceName

  if (
    sequence[0].kind === ESpanKind.SPAN_KIND_CLIENT
    && sequence[1].kind === ESpanKind.SPAN_KIND_SERVER
  ) {
    serviceName = sequence[1].componentName
  } else {
    serviceName = sequence[0].componentName
  }

  const rootSpanId = getFlowRootSpanId({
    workspaceId,
    projectId,
    serviceName,
    httpEndpoint,
    httpMethod,
  })
  const flowId = crypto.createHash('md5').update(rootSpanId).digest('hex')

  // The check before the spans were kept sees the request's first span only: not what the
  // spans of the whole trace make of the endpoint (a client span that got its route from
  // the server it called)
  if (await FlowMetadataModel.exists({ rootSpanId })) {
    return
  }

  const externalServiceDetections = OtelSpanParser.extractExternalComponentsFromFlowSequence(
    flow.workspaceId,
    flow.projectId,
    flow.integrationId,
    flow.sequence,
  )

  if (externalServiceDetections.length) {
    const dedupedExternalServiceDetections = removeDuplicatesByKey(
      externalServiceDetections,
      'collapse_id',
    )

    await RadarDetectionService.createDetections(dedupedExternalServiceDetections)
  }

  const _flow: IFlow = {
    id: flowId,
    workspaceId: flow.workspaceId,
    projectId: flow.projectId,
    sequence,
    Timestamp: new Date(),
  }

  const componentNames = [...new Set(sequence
    .map(({ componentName }) => componentName))]



  await Promise.all([
    FlowMetadataModel.createFlowMetadata({
      id: flowId,
      workspace: flow.workspaceId,
      project: flow.projectId,
      rootSpanId,
      ...flow.entityPlatformId
        ? { platformIds: [flow.entityPlatformId] }
        : {},
      ...flow.environmentName
        ? { environmentNames: [flow.environmentName] }
        : {},
      componentNames,
      name: flowName,
    }),
    createFlow(_flow),
  ])
}

export const listUniqueComponentsFromFlows = async (
  filter: {
    workspaceId: string,
    projectId: string,
  },
): Promise<string[]> => {
  return FlowModel.listUniqueComponentNames(filter)
}
