import {
  type IIssue,
  type IIssueIgnoreRule,
  IssueIgnoreRuleField,
  IssueIgnoreRuleMatch,
  IssueSeverityLevel,
} from '@multiplayer/types'
import { getUserRegexError, MAX_REGEX_IGNORE_RULES } from '@multiplayer/util-shared'
import { RE2JS } from 're2js'
import logger from '@multiplayer/logger'
import { ESpanKind } from '../types'

// RE2 matches in time linear in the input times the compiled program's size, whatever the
// pattern. Both are bounded, and so is the number of patterns a project runs on each error:
// (a?){1000} fits in 200 characters but compiles to thousands of instructions.
const MAX_REGEX_INPUT_LENGTH = 1000
export const MAX_REGEX_PROGRAM_SIZE = 300
export { MAX_REGEX_IGNORE_RULES }
// Without the program's size (another re2js version), counted repetition is bounded instead
const LARGE_REPEAT_COUNT = /\{\s*(?:\d{3,}|[3-9]\d)\s*(?:,\s*\d*\s*)?\}|\{\s*\d*\s*,\s*(?:\d{3,}|[3-9]\d)\s*\}/

const getProgramSize = (regExp: RE2JS): number | undefined => {
  // Internal to re2js (pinned): a test fails if a version no longer exposes it
  const size = (regExp as any)?.re2Input?.prog?.inst?.length
  return typeof size === 'number' ? size : undefined
}

const getProgramSizeError = (pattern: string, regExp: RE2JS): string | undefined => {
  const size = getProgramSize(regExp)
  if (size === undefined ? LARGE_REPEAT_COUNT.test(pattern) : size > MAX_REGEX_PROGRAM_SIZE) {
    return 'is too complex: repeat less, e.g. {1,20} rather than {1,1000}'
  }
  return undefined
}

export enum IssueSkipReason {
  CATEGORY = 'CATEGORY',
  CLIENT_ERROR = 'CLIENT_ERROR',
  KNOWN_NOISE = 'KNOWN_NOISE',
  IGNORE_RULE = 'IGNORE_RULE',
}

export interface IssueFilterSettings {
  createOnlyForCategories?: string[]
  ignoreClientErrors?: boolean
  ignoreKnownNoise?: boolean
  ignoreRules?: IIssueIgnoreRule[]
}

/**
 * The span's message and URLs as recorded. The issue holds them normalized (`User {numId} not
 * found`, `/users/{numId}`); rules and noise match both, so a rule written from what a user saw
 * in a log or a trace matches too.
 */
export interface IssueRawValues {
  message?: string
  urls?: string[]
}

interface KnownNoise {
  name: string
  matches: (issue: IIssue, raw: IssueRawValues) => boolean
}

const text = (issue: IIssue, raw: IssueRawValues) => `${issue.title || ''}\n${issue.metadata?.message || ''}\n${raw.message || ''}`
const url = (issue: IIssue, raw: IssueRawValues) => `${issue.metadata?.httpUrl || ''} ${issue.metadata?.httpTarget || ''} ${(raw.urls || []).join(' ')}`

// Hosts that only telemetry SDKs and cloud metadata probes call: their failures say nothing about
// the app (a GCP resource detector run outside GCP, an APM agent without network access)
const TELEMETRY_HOSTS = /\b(?:metadata\.google\.internal|169\.254\.169\.254|collector(?:-\d+)?\.newrelic\.com|[a-z0-9.-]+\.newrelic\.com|[a-z0-9.-]*ingest(?:\.[a-z]+)?\.sentry\.io|[a-z0-9.-]+\.datadoghq\.(?:com|eu)|[a-z0-9.-]+\.honeycomb\.io)\b/i

/**
 * Errors every app sees and nobody fixes. Each entry must be specific enough that it never hides
 * a defect of the app itself.
 */
export const KNOWN_NOISE: KnownNoise[] = [{
  // Browsers report it when a resize callback triggers another layout: benign by spec
  name: 'ResizeObserver loop',
  matches: (issue, raw) => /ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)/.test(text(issue, raw)),
}, {
  // A cross-origin script failed: the browser hides everything about it
  name: 'Opaque cross-origin script error',
  matches: issue => /^Script error\.?$/.test((issue.metadata?.message || issue.title || '').trim()),
}, {
  name: 'Telemetry or cloud metadata endpoint unreachable',
  matches: (issue, raw) => TELEMETRY_HOSTS.test(text(issue, raw)) || TELEMETRY_HOSTS.test(url(issue, raw)),
}]

const ruleValue = (issue: IIssue, raw: IssueRawValues, field: IssueIgnoreRuleField): string[] => {
  switch (field) {
    case IssueIgnoreRuleField.MESSAGE:
      return [issue.title, issue.metadata?.message, raw.message].filter(Boolean) as string[]
    case IssueIgnoreRuleField.TYPE:
      return [issue.metadata?.type].filter(Boolean) as string[]
    case IssueIgnoreRuleField.SERVICE:
      return [issue.service?.serviceName].filter(Boolean) as string[]
    case IssueIgnoreRuleField.URL:
      return [issue.metadata?.httpUrl, issue.metadata?.httpTarget, issue.metadata?.httpRoute, ...raw.urls || []]
        .filter(Boolean) as string[]
    default:
      return []
  }
}

/**
 * Why a pattern can't be an ignore rule, or undefined when it can: the shared check, then whether
 * RE2 compiles it.
 */
export const getIgnoreRuleRegexError = (pattern: string): string | undefined => {
  const error = getUserRegexError(pattern)

  if (error) {
    return error
  }

  try {
    return getProgramSizeError(pattern, RE2JS.compile(pattern, RE2JS.CASE_INSENSITIVE))
  } catch (compileError: any) {
    return `is not supported: ${compileError.message}`
  }
}

const regexCache = new Map<string, RE2JS | null>()

// Users' patterns run with RE2: linear in the input whatever the pattern, so a rule can never
// stall ingestion, which every project shares. JavaScript's RegExp backtracks and can.
const toRegExp = (pattern: string): RE2JS | null => {
  if (!regexCache.has(pattern)) {
    let regExp: RE2JS | null = null
    // An invalid or too complex pattern never matches; validation rejects it when the rule is
    // saved (rules saved through another route, or before a limit existed, are checked here)
    if (!getUserRegexError(pattern)) {
      try {
        const compiled = RE2JS.compile(pattern, RE2JS.CASE_INSENSITIVE)
        regExp = getProgramSizeError(pattern, compiled) ? null : compiled
      } catch (error) {
        logger.warn({ err: error, pattern }, '[ISSUE_FILTER] Ignore rule pattern does not compile')
      }
    }
    if (regexCache.size > 1000) {
      regexCache.clear()
    }
    regexCache.set(pattern, regExp)
  }

  return regexCache.get(pattern) as RE2JS | null
}

export const matchesIgnoreRule = (
  issue: IIssue,
  rule: IIssueIgnoreRule,
  raw: IssueRawValues = {},
): boolean => {
  if (rule.enabled === false || !rule.value) {
    return false
  }

  const needle = rule.value.toLowerCase()

  return ruleValue(issue, raw, rule.field).some((value) => {
    switch (rule.match) {
      case IssueIgnoreRuleMatch.EQUALS:
        return value.toLowerCase() === needle
      case IssueIgnoreRuleMatch.CONTAINS:
        return value.toLowerCase().includes(needle)
      case IssueIgnoreRuleMatch.REGEX:
        return !!toRegExp(rule.value)?.matcher(value.slice(0, MAX_REGEX_INPUT_LENGTH)).find()
      default:
        return false
    }
  })
}

const isClientErrorOfIncomingRequest = (issue: IIssue): boolean => {
  const status = issue.metadata?.httpStatusCode

  // The status of an outgoing request (CLIENT) is kept: a 4xx there is usually the caller's bug.
  // Spans that carry no status (an INTERNAL span where the exception was recorded) are kept too.
  return issue.metadata?.spanKind === ESpanKind.SPAN_KIND_SERVER
    && typeof status === 'number'
    && status >= 400
    && status < 500
}

/** Why an error span should not become an issue, or undefined when it should. */
export const getSkipReason = (
  issue: IIssue,
  settings: IssueFilterSettings = {},
  raw: IssueRawValues = {},
): IssueSkipReason | undefined => {
  const categories = settings.createOnlyForCategories || []
  // No categories selected means no restriction
  if (categories.length && !categories.includes(issue.category)) {
    return IssueSkipReason.CATEGORY
  }

  // Both default to on: projects created before these settings existed get them too
  if (settings.ignoreClientErrors !== false && isClientErrorOfIncomingRequest(issue)) {
    return IssueSkipReason.CLIENT_ERROR
  }

  if (settings.ignoreKnownNoise !== false && KNOWN_NOISE.some(noise => noise.matches(issue, raw))) {
    return IssueSkipReason.KNOWN_NOISE
  }

  // The first enabled regular expressions only: what a project's rules may cost per error is bounded
  let regexRules = 0
  const ignoreRules = (settings.ignoreRules || []).filter((rule) => {
    if (rule.match !== IssueIgnoreRuleMatch.REGEX || rule.enabled === false) return true
    return ++regexRules <= MAX_REGEX_IGNORE_RULES
  })

  if (ignoreRules.some(rule => matchesIgnoreRule(issue, rule, raw))) {
    return IssueSkipReason.IGNORE_RULE
  }

  return undefined
}

/**
 * A first severity for an issue nobody has triaged. Deliberately coarse: it only orders the list
 * and feeds severity alert rules; a user's choice always wins over it.
 */
export const getAutoSeverity = (issue: IIssue): IssueSeverityLevel => {
  const status = issue.metadata?.httpStatusCode
  const isIncoming = issue.metadata?.spanKind === ESpanKind.SPAN_KIND_SERVER

  if (isIncoming && typeof status === 'number' && status >= 500) {
    return IssueSeverityLevel.HIGH
  }

  if (typeof status === 'number' && status >= 400 && status < 500) {
    return IssueSeverityLevel.LOW
  }

  return IssueSeverityLevel.MEDIUM
}
