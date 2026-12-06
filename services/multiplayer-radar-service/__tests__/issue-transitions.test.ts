import {
  AlertRuleConditionType,
  IssueSeverityLevel,
} from '@multiplayer/types'
import * as AlertService from '../src/services/alert.service'
import { getTransitionConditionTypes } from '../src/services/issue-update.service'
import { AlertRulesCache } from '../src/cache'

describe('Issue transitions', () => {
  const state = (patch: Record<string, unknown>) => ({ resolved: false, archived: false, ...patch })

  it('count a user confirming a guessed high severity as the first triage', () => {
    expect(getTransitionConditionTypes(
      state({ severity: IssueSeverityLevel.HIGH, autoSeverity: true }),
      state({ severity: IssueSeverityLevel.HIGH, autoSeverity: false }),
    )).toEqual([AlertRuleConditionType.NEW_ISSUE_SEVERITY_MARKED_AS_HIGH])
  })

  it('do not announce a guessed severity, nor changes that leave it guessed', () => {
    expect(getTransitionConditionTypes(
      state({ resolved: true, severity: IssueSeverityLevel.HIGH, autoSeverity: true }),
      state({ resolved: false, severity: IssueSeverityLevel.HIGH, autoSeverity: true }),
    )).toEqual([AlertRuleConditionType.ISSUE_MARKED_AS_UNRESOLVED])
  })

  it('tell raising a triaged severity from a first triage', () => {
    expect(getTransitionConditionTypes(
      state({ severity: IssueSeverityLevel.MEDIUM, autoSeverity: false }),
      state({ severity: IssueSeverityLevel.HIGH, autoSeverity: false }),
    )).toEqual([AlertRuleConditionType.EXISTING_ISSUE_SEVERITY_MARKED_AS_HIGH])
    expect(getTransitionConditionTypes(
      state({ severity: IssueSeverityLevel.HIGH, autoSeverity: false }),
      state({ severity: IssueSeverityLevel.HIGH, autoSeverity: false }),
    )).toEqual([])
  })
})

describe('New issue alert rules', () => {
  const rule = (id: string, environmentName?: string) => ({
    _id: id,
    conditionOperator: 'ALL',
    conditions: [{ type: AlertRuleConditionType.NEW_ISSUE_CREATED }],
    filterOperator: 'SOME',
    filters: [],
    ...environmentName ? { scope: { environmentName } } : {},
  })
  const occurrence = (flags: { isNewIssue: boolean, isNewInEnvironment: boolean }) => ({
    issue: { componentHash: 'c', service: { serviceNameSlug: 'api', environmentSlug: 'production' } } as any,
    span: {} as any,
    ...flags,
  })
  const matching = async (flags: { isNewIssue: boolean, isNewInEnvironment: boolean }) =>
    (await AlertService.checkAlertRules('w', 'p', occurrence(flags))).map(({ _id }) => _id)

  beforeEach(() => {
    jest.spyOn(AlertRulesCache, 'get').mockResolvedValue([rule('any'), rule('production', 'Production')] as any)
  })

  afterEach(() => jest.restoreAllMocks())

  it('scoped to an environment fire for issues new to that environment', async () => {
    // First seen in staging, now in production
    expect(await matching({ isNewIssue: false, isNewInEnvironment: true })).toEqual(['production'])
  })

  it('without an environment fire once per issue', async () => {
    expect(await matching({ isNewIssue: true, isNewInEnvironment: true })).toEqual(['any', 'production'])
    expect(await matching({ isNewIssue: false, isNewInEnvironment: false })).toEqual([])
  })
})
