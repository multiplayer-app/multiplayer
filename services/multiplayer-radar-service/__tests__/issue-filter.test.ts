import {
  IIssue,
  IssueCategoryEnum,
  IssueIgnoreRuleField,
  IssueIgnoreRuleMatch,
  IssueSeverityLevel,
} from '@multiplayer/types'
import { getUserRegexError } from '@multiplayer/util-shared'
import { getIssueFromSpan, getRawIssueValues } from '../src/libs/otlp.lib'
import {
  getAutoSeverity,
  getIgnoreRuleRegexError,
  getSkipReason,
  MAX_REGEX_IGNORE_RULES,
  IssueSkipReason,
  matchesIgnoreRule,
} from '../src/libs/issue-filter.lib'
import { buildErrorSpan, FIXTURES } from './helper/error-spans'

const issueOf = (name: keyof typeof FIXTURES) => getIssueFromSpan(buildErrorSpan(FIXTURES[name])) as IIssue

const issueWith = (patch: { title?: string, metadata?: Partial<IIssue['metadata']>, serviceName?: string }) => {
  const issue = issueOf('serverException500')
  return {
    ...issue,
    title: patch.title ?? issue.title,
    metadata: { ...issue.metadata, ...patch.metadata },
    service: { ...issue.service, serviceName: patch.serviceName ?? issue.service.serviceName },
  } as IIssue
}

describe('Client errors of incoming requests', () => {
  it('are not issues by default: a 4xx answer is the caller\'s mistake', () => {
    expect(getSkipReason(issueOf('serverValidation400'))).toBe(IssueSkipReason.CLIENT_ERROR)
  })

  it('are issues when the project opts out', () => {
    expect(getSkipReason(issueOf('serverValidation400'), { ignoreClientErrors: false })).toBeUndefined()
  })

  it('do not hide server errors or a 4xx this service got from another one', () => {
    expect(getSkipReason(issueOf('serverException500'))).toBeUndefined()
    // An outgoing request answered 404: usually a bug of the caller, this service
    expect(getSkipReason(issueWith({ metadata: { spanKind: 3, httpStatusCode: 404 } }))).toBeUndefined()
  })
})

describe('Known noise', () => {
  it('ignores failed cloud metadata and telemetry probes', () => {
    expect(getSkipReason(issueOf('dnsTrailingDot'))).toBe(IssueSkipReason.KNOWN_NOISE)
    expect(getSkipReason(issueOf('dnsNoDot'))).toBe(IssueSkipReason.KNOWN_NOISE)
    expect(getSkipReason(issueWith({ title: 'connect ETIMEDOUT collector.newrelic.com' })))
      .toBe(IssueSkipReason.KNOWN_NOISE)
  })

  it('ignores browser errors nobody can act on', () => {
    expect(getSkipReason(issueWith({ title: 'ResizeObserver loop completed with undelivered notifications.' })))
      .toBe(IssueSkipReason.KNOWN_NOISE)
    expect(getSkipReason(issueWith({ title: 'Script error.', metadata: { message: 'Script error.' } })))
      .toBe(IssueSkipReason.KNOWN_NOISE)
  })

  it('keeps errors that only mention a similar word', () => {
    expect(getSkipReason(issueWith({ title: 'Script error in checkout: total is NaN', metadata: { message: 'Script error in checkout: total is NaN' } })))
      .toBeUndefined()
    expect(getSkipReason(issueWith({ title: 'getaddrinfo ENOTFOUND payments.internal' }))).toBeUndefined()
  })

  it('is reported when the project opts out', () => {
    expect(getSkipReason(issueOf('dnsNoDot'), { ignoreKnownNoise: false })).toBeUndefined()
  })
})

describe('Ignore rules', () => {
  const rule = (field: IssueIgnoreRuleField, match: IssueIgnoreRuleMatch, value: string, enabled?: boolean) => ({
    field,
    match,
    value,
    ...enabled === undefined ? {} : { enabled },
  })

  it('match the message, type, service or URL', () => {
    const issue = issueOf('serverException500')

    expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.MESSAGE, IssueIgnoreRuleMatch.CONTAINS, 'READING \'accountId\''))).toBe(true)
    expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.TYPE, IssueIgnoreRuleMatch.EQUALS, 'typeerror'))).toBe(true)
    expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.SERVICE, IssueIgnoreRuleMatch.EQUALS, issue.service.serviceName))).toBe(true)
    expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.URL, IssueIgnoreRuleMatch.REGEX, '^/v1/filings$'))).toBe(true)
    expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.URL, IssueIgnoreRuleMatch.REGEX, '^/v2/'))).toBe(false)
  })

  it('skip the issue unless disabled', () => {
    const ignoreRules = [rule(IssueIgnoreRuleField.TYPE, IssueIgnoreRuleMatch.EQUALS, 'TypeError')]

    expect(getSkipReason(issueOf('serverException500'), { ignoreRules })).toBe(IssueSkipReason.IGNORE_RULE)
    expect(getSkipReason(issueOf('serverException500'), { ignoreRules: [{ ...ignoreRules[0], enabled: false }] }))
      .toBeUndefined()
  })

  it('also match the message and URL as recorded, before ids and numbers are masked', () => {
    const span = buildErrorSpan({
      ...FIXTURES.serverException500,
      attributes: { ...FIXTURES.serverException500.attributes, 'url.path': '/v1/filings/123/avatar' },
      exception: { ...FIXTURES.serverException500.exception, message: 'Quota exceeded for user 42' },
    })
    const issue = getIssueFromSpan(span) as IIssue
    const raw = getRawIssueValues(span)
    const message = rule(IssueIgnoreRuleField.MESSAGE, IssueIgnoreRuleMatch.CONTAINS, 'for user 42')

    expect(issue.metadata.message).not.toContain('42')
    expect(matchesIgnoreRule(issue, message)).toBe(false)
    expect(matchesIgnoreRule(issue, message, raw)).toBe(true)
    expect(getSkipReason(issue, { ignoreRules: [message] }, raw)).toBe(IssueSkipReason.IGNORE_RULE)
    expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.URL, IssueIgnoreRuleMatch.EQUALS, '/v1/filings/123/avatar'), raw))
      .toBe(true)
  })

  it('run in linear time whatever the pattern: no rule can stall ingestion', () => {
    const backtracking = ['(\\w+\\s?)+$', '(a|aa)+$', '((a+))+$', '(.*,){20}x']
    // Within the length rules run on: the `!` that makes them fail is part of the input
    const issue = issueWith({ title: `${'a'.repeat(990)}!`, metadata: { message: `${'a,'.repeat(490)}!` } })
    const started = Date.now()

    for (const pattern of backtracking) {
      expect(getIgnoreRuleRegexError(pattern)).toBeUndefined()
      expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.MESSAGE, IssueIgnoreRuleMatch.REGEX, pattern))).toBe(false)
    }
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('reject patterns whose compiled program is too large: RE2 is linear in it too', () => {
    // 192 characters, thousands of instructions: about 2 s per value without the limit
    const huge = `${'(a?){1000}'.repeat(19)}zz`
    const issue = issueWith({ title: 'a'.repeat(999) })
    const started = Date.now()

    expect(getIgnoreRuleRegexError(huge)).toMatch(/too complex/)
    expect(getIgnoreRuleRegexError('(a?){20}zz')).toBeUndefined()
    expect(matchesIgnoreRule(issue, rule(IssueIgnoreRuleField.MESSAGE, IssueIgnoreRuleMatch.REGEX, huge))).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('measure the compiled program: the size limit depends on it', () => {
    const { RE2JS } = jest.requireActual('re2js')
    expect((RE2JS.compile('(a?){10}zz') as any).re2Input?.prog?.inst?.length).toBeGreaterThan(10)
  })

  it('run only the first enabled regular expressions of a project', () => {
    const issue = issueOf('serverException500')
    const misses = Array.from({ length: MAX_REGEX_IGNORE_RULES }, (_, i) => rule(IssueIgnoreRuleField.MESSAGE, IssueIgnoreRuleMatch.REGEX, `^never-${i}$`))
    const hit = rule(IssueIgnoreRuleField.TYPE, IssueIgnoreRuleMatch.REGEX, '^TypeError$')
    const disabled = rule(IssueIgnoreRuleField.MESSAGE, IssueIgnoreRuleMatch.REGEX, '^x$', false)

    expect(getSkipReason(issue, { ignoreRules: [...misses, hit] })).toBeUndefined()
    expect(getSkipReason(issue, { ignoreRules: [disabled, ...misses.slice(1), hit] })).toBe(IssueSkipReason.IGNORE_RULE)
    // Plain text rules are not limited
    expect(getSkipReason(issue, { ignoreRules: [...misses, rule(IssueIgnoreRuleField.TYPE, IssueIgnoreRuleMatch.EQUALS, 'TypeError')] }))
      .toBe(IssueSkipReason.IGNORE_RULE)
  })

  it('never match with an invalid pattern', () => {
    expect(matchesIgnoreRule(issueOf('serverException500'), rule(IssueIgnoreRuleField.MESSAGE, IssueIgnoreRuleMatch.REGEX, '(unclosed')))
      .toBe(false)
  })

  it('match case-insensitively', () => {
    expect(matchesIgnoreRule(issueOf('serverException500'), rule(IssueIgnoreRuleField.TYPE, IssueIgnoreRuleMatch.REGEX, '^typeerr')))
      .toBe(true)
  })
})

describe('User regular expressions', () => {
  it('are accepted when RE2 runs them', () => {
    expect(getUserRegexError('^Timeout after \\d+ms$')).toBeUndefined()
    expect(getUserRegexError('(ECONNRESET|EPIPE)')).toBeUndefined()
    expect(getUserRegexError('(a+)+')).toBeUndefined()
    // An escaped parenthesis or backslash is a literal
    expect(getUserRegexError('\\(\\?=x\\)')).toBeUndefined()
    expect(getUserRegexError('C:\\\\1')).toBeUndefined()
  })

  it('are rejected when invalid, too long, or using what RE2 lacks', () => {
    expect(getUserRegexError('(unclosed')).toMatch(/not a valid/)
    expect(getUserRegexError('a'.repeat(201))).toMatch(/at most/)
    expect(getUserRegexError('(a)\\1')).toMatch(/back-references/)
    expect(getUserRegexError('(?<n>a)\\k<n>')).toMatch(/back-references/)
    expect(getUserRegexError('foo(?=bar)')).toMatch(/lookahead/)
    expect(getUserRegexError('(?<!foo)bar')).toMatch(/lookahead/)
    expect(getUserRegexError('\\u0041')).toMatch(/code point/)
  })

  it('are checked against RE2 itself on the server', () => {
    expect(getIgnoreRuleRegexError('[^]')).toMatch(/not supported/)
    expect(getIgnoreRuleRegexError('^Request aborted')).toBeUndefined()
  })
})

describe('Categories', () => {
  it('restrict issues only when some are selected', () => {
    expect(getSkipReason(issueOf('serverException500'), { createOnlyForCategories: [] })).toBeUndefined()
    expect(getSkipReason(issueOf('serverException500'), { createOnlyForCategories: [IssueCategoryEnum.ERROR] }))
      .toBe(issueOf('serverException500').category === IssueCategoryEnum.ERROR ? undefined : IssueSkipReason.CATEGORY)
  })
})

describe('Auto severity', () => {
  it('is high for a server error answered to a caller', () => {
    expect(getAutoSeverity(issueOf('serverException500'))).toBe(IssueSeverityLevel.HIGH)
  })

  it('is low for client errors and medium otherwise', () => {
    expect(getAutoSeverity(issueOf('serverValidation400'))).toBe(IssueSeverityLevel.LOW)
    expect(getAutoSeverity(issueOf('webChunkA'))).toBe(IssueSeverityLevel.MEDIUM)
    // A 5xx this service got from another one is that one's error first
    expect(getAutoSeverity(issueWith({ metadata: { spanKind: 3, httpStatusCode: 502 } }))).toBe(IssueSeverityLevel.MEDIUM)
  })
})
