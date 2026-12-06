/**
 * FROZEN copy of the issue fingerprint (title, titleHash, componentHash, hash) as computed before
 * fingerprint v2. Do not edit: it exists only to find issues stored under v1 keys, so that their
 * state (resolved, archived, severity, solution) carries over when v2 re-keys them. The stored
 * stack trace is normalized, so v1 keys cannot be recomputed from Mongo: only from the span.
 * Remove once no issue with `fingerprintVersion` < 2 is seen any more (issues expire 90 days
 * after `lastSeen`).
 */
import { slugifyString } from '@multiplayer/util-shared'
import {
  ATTR_MULTIPLAYER_WORKSPACE_ID,
  ATTR_MULTIPLAYER_PROJECT_ID,
  ATTR_MULTIPLAYER_ISSUE_CUSTOM_HASH,
} from '@multiplayer-app/session-recorder-node'
import { OtelSemconv } from '@multiplayer/util'
import {
  OtelSpanCh,
  IIssue,
  IssueCategoryEnum,
} from '@multiplayer/types'
import { createHash } from 'crypto'
import {
  SEMRESATTRS_SERVICE_NAME,
  SEMRESATTRS_SERVICE_VERSION,
  SEMRESATTRS_DEPLOYMENT_ENVIRONMENT,
  SEMATTRS_HTTP_METHOD,
  SEMATTRS_HTTP_ROUTE,
  SEMATTRS_HTTP_URL,
  SEMATTRS_HTTP_TARGET,
  OTEL_STATUS_CODE_VALUE_ERROR,
} from '@opentelemetry/semantic-conventions'
import { ESpanKind } from '../types'

export interface IssueFingerprint {
  title: string
  titleHash: string
  componentHash: string
  hash: string
}

const isErrorSpan = (span: OtelSpanCh): boolean => {
  return span.StatusCode === OTEL_STATUS_CODE_VALUE_ERROR
    || (!!span.SpanAttributes?.['exception.type'] && !!span.SpanAttributes?.['exception.message'])
}

const sanitizeStacktraceFilenames = (stack?: string): string => {
  if (!stack) return ''
  const filenameRegex = /([A-Za-z]:)?[^:\s)]+[\\/]+([^:\s)]+)(:\d+(?::\d+)?)?/g
  return String(stack).split('\n').map(line => line.replace(filenameRegex, '$2$3')).join('\n')
}

// The `exception` event carries the stack trace; other events (timings, logs) may come first
const getExceptionEventAttributes = (span: OtelSpanCh): Record<string, any> | undefined => {
  const flattenedAttributes = span['Events.Attributes']
  if (Array.isArray(flattenedAttributes) && flattenedAttributes.length) {
    const exceptionIndex = (span['Events.Name'] || []).indexOf('exception')
    return flattenedAttributes[exceptionIndex >= 0 ? exceptionIndex : 0]
  }

  const events = Array.isArray(span?.Events) ? span.Events : []
  return (events.find(event => event?.Name === 'exception') || events[0])?.Attributes
}

// `exception.message` first; otherwise an attribute named like a message (`*.message`), which
// excludes ids and sizes such as `messaging.message.id`
const getErrorMessageAttribute = (attributes: Record<string, any> = {}) => {
  if (attributes['exception.message']) {
    return attributes['exception.message']
  }

  const key = Object.keys(attributes).find(name => name === 'message' || name.endsWith('.message'))
  return key ? attributes[key] : undefined
}

const normalizeString = (title: string): string => {
  try {
    if (!title) return ''

    let normalized = title

    normalized = normalized.replace(
      /\b(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s+(https?:\/\/[^\s)]+|\/[^\s)]+)/g,
      (match) => {
        const [method, path] = match.split(/\s+/)
        return `${method} ${normalizeHttpEndpoint(path)}`
      },
    )

    if (/^(\/[^\s)]+|[A-Za-z0-9.-]+:\d+\/[^\s)]+)$/.test(normalized)) {
      normalized = normalizeHttpEndpoint(normalized)
    }

    const urls: string[] = []
    normalized = normalized.replace(
      /(https?:\/\/[^\s)]+)/gi,
      (url) => normalizeHttpEndpoint(url) as string,
    )

    // Replace UUIDs (standard format: 8-4-4-4-12 hex chars)
    normalized = normalized.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '{uuid}')

    // Replace MongoDB ObjectIDs (24 hex chars)
    normalized = normalized.replace(/\b[0-9a-f]{24}\b/gi, '{mongoId}')

    // Replace Stripe IDs (prefix_alphanumeric format)
    // Common prefixes: cus_, ch_, sub_, pi_, pm_, in_, src_, card_, ba_, acct_, etc.
    normalized = normalized.replace(/\b[a-z]{2,5}_[A-Za-z0-9]{14,}/g, '{stripeId}')

    // Replace email addresses
    normalized = normalized.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '{email}')

    // Replace IPv6 addresses (simplified pattern)
    // Use negative lookbehind to avoid matching line:column numbers in stack traces (e.g., file.js:12:34)
    normalized = normalized.replace(/(?<![.\w])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b/gi, '{ipV6}')

    // Replace IPv4 addresses
    normalized = normalized.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '{ipV4}')

    // Replace ISO 8601 timestamps
    normalized = normalized.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '{timestamp}')

    // Replace Unix timestamps (10 or 13 digits)
    normalized = normalized.replace(/\b\d{10}(?:\d{3})?\b/g, '{timestamp}')

    // Replace JWT tokens (header.payload.signature format, base64-like)
    normalized = normalized.replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '{jwt}')

    // Replace generic long hex strings (16+ chars) that weren't caught above
    normalized = normalized.replace(/\b[0-9a-f]{16,}\b/gi, '{hexId}')

    // Replace semantic version numbers before numId so digits in x.y.z aren't consumed first
    normalized = normalized.replace(/\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/g, '{version}')

    // Replace negative integers before numId so -1 -> {numId} not -{numId}
    normalized = normalized.replace(/(?<![.\w])-\d+\b/g, '{numId}')

    // Replace all standalone positive integers
    normalized = normalized.replace(/\b\d+\b/g, '{numId}')

    // Finally, replace remaining non-alphanumeric chars with dashes and lowercase
    // normalized = normalized.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()

    // // Clean up multiple consecutive dashes and trim
    // normalized = normalized.replace(/-+/g, '-').replace(/^-+|-+$/g, '')


    normalized = normalized.replace(/https?:\/\/[^\s)]+/gi, (url) => {
      const index = urls.length
      urls.push(url)
      return `__URL_${index}__`
    })

    normalized = normalized.replace(/\b(?=[A-Za-z0-9:_@.-]{16,}\b)(?=[A-Za-z0-9:_@.-]*[A-Z])(?=[A-Za-z0-9:_@.-]*[a-z])(?=[A-Za-z0-9:_@.-]*\d)[A-Za-z0-9:_@.-]+\b/g, (s) => {
      if (s.includes('{') || s.includes('}')) return s
      if (/^[_a-zA-Z]\w*(?:\.[_a-zA-Z]\w*)+$/.test(s)) return s
      return '{id}'
    })

    normalized = normalized.replace(/__URL_(\d+)__/g, (_, i) => urls[i])

    return normalized
  } catch (error) {
    throw error
  }
}

const normalizeHttpPathSegment = (segment, index = -1) => {
  if (!segment) {
    return segment
  }

  try {
    segment = decodeURIComponent(segment)

    if (/^[0-9a-f-]{36}$/i.test(segment)) {
      return '{uuid}'
    }

    if (
      index === 1
      && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(segment)
    ) {
      return segment
    }

    const file = segment.match(/^(.+)\.([A-Za-z0-9]+)$/)
    if (file) {
      return `{id}.${file[2]}`
    }

    if (/^[A-Za-z0-9:%@._-]{15,}$/.test(segment) && /[:@]/.test(segment)) {
      return '{id}'
    }

    if (
      segment.length >= 10 &&
      /[A-Z]/.test(segment) &&
      /[a-z]/.test(segment) &&
      /\d/.test(segment)
    ) {
      return '{id}'
    }

    return segment
  } catch (error) {
    return segment
  }
}

const normalizeHttpEndpoint = (inputUrl: string): string => {
  const base = 'http://dummy'
  const hasScheme = inputUrl.startsWith('http://') || inputUrl.startsWith('https://')
  const isAbsolutePath = inputUrl.startsWith('/')
  const urlToParse = !hasScheme && !isAbsolutePath
    ? `http://${inputUrl}`
    : inputUrl

  const url = new URL(urlToParse, base)

  const params = [...url.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key]) => `${key}={${key}}`)
    .join('&')

  const normalizedPath = url.pathname
    .split('/')
    .map((segment, index) => normalizeHttpPathSegment(segment, index))
    .join('/')

  const normalizedQuery = params ? `?${params}` : ''

  if (!hasScheme) {
    if (isAbsolutePath) {
      return normalizedPath + normalizedQuery
    }
    return `${url.host}${normalizedPath}${normalizedQuery}`
  }

  return `${url.protocol}//${url.host}${normalizedPath}${normalizedQuery}`
}

const getIssueTitle = (issue: Partial<IIssue>): string => {
  let defaultTitle = ''

  if (
    issue?.metadata?.spanKind
    && [ESpanKind.SPAN_KIND_CLIENT, ESpanKind.SPAN_KIND_PRODUCER].includes(issue?.metadata?.spanKind)
  ) {
    defaultTitle = 'Outgoing'
  } else {
    defaultTitle = 'Incoming'
  }
  defaultTitle += ' request failed'

  if (
    issue?.metadata?.httpMethod
    && (issue?.metadata?.httpTarget || issue?.metadata?.httpUrl || issue?.metadata?.httpRoute)
  ) {
    defaultTitle += ` ${issue.metadata.httpMethod} ${issue.metadata.httpTarget || issue.metadata.httpUrl || issue.metadata.httpRoute}`
  }

  const title = normalizeString(issue.metadata?.message || issue.metadata?.stacktrace || defaultTitle)

  return title
}

const getIssueFromSpanV1 = (
  span: OtelSpanCh,
): IIssue | undefined => {
  if (!isErrorSpan(span)) {
    return
  }

  const workspaceId = span.SpanAttributes[ATTR_MULTIPLAYER_WORKSPACE_ID]
  const projectId = span.SpanAttributes[ATTR_MULTIPLAYER_PROJECT_ID]

  const serviceVersion = span.ResourceAttributes[SEMRESATTRS_SERVICE_VERSION]
  const environmentName = OtelSemconv.getAttributeFromMap(span.ResourceAttributes, SEMRESATTRS_DEPLOYMENT_ENVIRONMENT)

  const httpMethod = OtelSemconv.getAttributeFromMap(span.SpanAttributes, SEMATTRS_HTTP_METHOD)
  const httpRoute = normalizeString(span.SpanAttributes[SEMATTRS_HTTP_ROUTE])
  const httpTarget = normalizeString(OtelSemconv.getAttributeFromMap(span.SpanAttributes, SEMATTRS_HTTP_TARGET))
  const httpUrl = normalizeString(OtelSemconv.getAttributeFromMap(span.SpanAttributes, SEMATTRS_HTTP_URL))
  const customHash = span.SpanAttributes[ATTR_MULTIPLAYER_ISSUE_CUSTOM_HASH]

  const serviceName = span.ServiceName || span?.ResourceAttributes[SEMRESATTRS_SERVICE_NAME] || span?.SpanAttributes[SEMRESATTRS_SERVICE_NAME] || ''
  const serviceNameSlug = slugifyString(serviceName)

  const environmentSlug = environmentName?.length
    ? slugifyString(environmentName)
    : undefined

  const errorEvent = getExceptionEventAttributes(span)

  const errorMessage = getErrorMessageAttribute(span?.SpanAttributes)
    || errorEvent?.['exception.message']
    || span.StatusMessage
  const errorStackTrace = errorEvent?.['exception.stacktrace']
  const errorType = errorEvent?.['exception.type']

  const sanitizedStacktrace = sanitizeStacktraceFilenames(errorStackTrace as string | undefined)
  const metadata = {
    spanKind: span.SpanKind,
    ...httpMethod && httpRoute ?
      { culprit: `${httpMethod || ''} ${httpRoute || ''}` }
      : {},
    httpTarget,
    httpUrl,
    httpMethod,
    httpRoute,

    stacktrace: normalizeString(errorStackTrace),
    message: normalizeString(errorMessage),
    type: errorType,
  }

  let category: IssueCategoryEnum = IssueCategoryEnum.ERROR

  if (metadata.stacktrace) {
    category = IssueCategoryEnum.EXCEPTION
  } else if (
    metadata.httpMethod
    || metadata.httpTarget
    || metadata.httpUrl
    || metadata.httpRoute
  ) {
    category = IssueCategoryEnum.HTTP_CLIENT
  } else if (Object.keys(span?.SpanAttributes).find(key => key.startsWith('db.'))) {
    category = IssueCategoryEnum.DB_QUERY
  }


  const issue: Partial<IIssue> = {
    workspace: workspaceId,
    project: projectId,

    resolved: false,
    archived: false,

    customHash,
    // hash,
    // titleHash,
    // componentHash,
    // title,

    category,

    metadata,

    service: {
      serviceName,
      release: serviceVersion,
      environment: environmentName,

      serviceNameSlug,
      environmentSlug,
    },
  }


  const title = getIssueTitle(issue)

  const baseHashObject = {
    workspaceId,
    projectId,
    category,
    serviceName,
    title,
    type: metadata?.type || '',
    ...(sanitizedStacktrace?.length
      ? { metadata: { stacktrace: normalizeString(sanitizedStacktrace) } }
      : { metadata }
    ),
  }
  const titleHashObject = {
    workspaceId,
    projectId,
    category,
    title,
    type: metadata?.type || '',
  }
  const hashObject = {
    ...baseHashObject,
    environmentName: environmentName || '',
    serviceVersion: serviceVersion || '',
    metadata: {
      ...metadata,
      ...baseHashObject.metadata,
    },
  }

  issue.title = title
  issue.titleHash = createHash('md5').update(JSON.stringify(titleHashObject)).digest('hex')
  issue.componentHash = createHash('md5').update(JSON.stringify(baseHashObject)).digest('hex')
  issue.hash = createHash('md5').update(JSON.stringify(hashObject)).digest('hex')


  return issue as IIssue
}

/** The v1 keys of an error span: the keys its issue was stored under before fingerprint v2. */
export const getFingerprintV1 = (span: OtelSpanCh): IssueFingerprint | undefined => {
  const issue = getIssueFromSpanV1(span)

  return issue
    ? {
      title: issue.title,
      titleHash: issue.titleHash,
      componentHash: issue.componentHash,
      hash: issue.hash,
    }
    : undefined
}
