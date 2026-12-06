import logger from '@multiplayer/logger'
import {
  IssueModel,
  IssueEndUserModel,
  type IIssueDocument,
  type IssueBulkFilter,
} from '@multiplayer/models'
import {
  AlertRuleConditionType,
  IssueSeverityLevel,
  type IIssue,
} from '@multiplayer/types'
import * as AlertService from './alert.service'
import { resetOccurrenceThrottle } from './issue.service'
import { IssueOccurrenceThrottleCache } from '../cache'

// A bulk change of more issues than this is a clean-up, not news: it alerts no rule
export const MAX_BULK_TRANSITION_ALERTS = 20

type IssueState = Pick<IIssue, 'resolved' | 'archived' | 'severity' | 'autoSeverity'>
// What the update routes validate: any subset of the triage fields
type IssueUpdatePayload = Parameters<typeof IssueModel.updateIssueById>[3]
type IssueBulkUpdatePayload = Parameters<typeof IssueModel.bulkUpdateIssues>[3]

// Issue state changes alert rules can subscribe to. "New" severity means the issue had no
// triaged severity yet (first triage); "existing" means it was raised to HIGH from another level.
// A guessed severity (autoSeverity) counts as none: a user confirming a guessed HIGH triages it.
export const getTransitionConditionTypes = (
  before: IssueState,
  after: IssueState,
): AlertRuleConditionType[] => {
  const conditionTypes: AlertRuleConditionType[] = []
  const triagedBefore = before.autoSeverity ? undefined : before.severity
  const triagedAfter = after.autoSeverity ? undefined : after.severity

  if (before.resolved && !after.resolved) {
    conditionTypes.push(AlertRuleConditionType.ISSUE_MARKED_AS_UNRESOLVED)
  }

  if (before.archived && !after.archived) {
    conditionTypes.push(AlertRuleConditionType.ISSUE_UNARCHIVED)
  }

  if (triagedAfter === IssueSeverityLevel.HIGH && triagedBefore !== IssueSeverityLevel.HIGH) {
    conditionTypes.push(triagedBefore === undefined || triagedBefore === null
      ? AlertRuleConditionType.NEW_ISSUE_SEVERITY_MARKED_AS_HIGH
      : AlertRuleConditionType.EXISTING_ISSUE_SEVERITY_MARKED_AS_HIGH)
  }

  return conditionTypes
}

// A severity a user sets is triaged, no longer guessed
const withTriage = <T extends { severity?: unknown }>(payload: T): T => (
  payload?.severity !== undefined ? { ...payload, autoSeverity: false } : payload
)

type IssueChange = { before: IssueState & Pick<IIssue, 'hash' | 'componentHash'>, after: IIssue | IIssueDocument }

/**
 * The alerts a state change of issues sends: once per issue and transition (an issue is stored
 * once per environment and release), none when a bulk change transitions more issues than
 * MAX_BULK_TRANSITION_ALERTS. Sent one after another, in the background.
 */
const sendTransitionAlerts = (workspaceId: string, projectId: string, changes: IssueChange[], bulk: boolean) => {
  const alerts = new Map<string, { issue: IIssue | IIssueDocument, conditionType: AlertRuleConditionType }>()

  for (const { before, after } of changes) {
    for (const conditionType of getTransitionConditionTypes(before, after)) {
      const key = `${after.componentHash}:${conditionType}`
      if (!alerts.has(key)) {
        alerts.set(key, { issue: after, conditionType })
      }
    }
  }

  const issueCount = new Set([...alerts.values()].map(({ issue }) => issue.componentHash)).size
  if (bulk && issueCount > MAX_BULK_TRANSITION_ALERTS) {
    logger.info(
      { workspaceId, projectId, issueCount },
      '[ALERT] Bulk change of many issues: no transition alerts',
    )
    return
  }

  void (async () => {
    for (const { issue, conditionType } of alerts.values()) {
      await AlertService.sendAlert(workspaceId, projectId, { issue, conditionType })
        .catch(err => logger.error(err, `[ALERT] Failed to send ${conditionType} alert`))
    }
  })()
}

export const updateIssue = async (
  workspaceId: string,
  projectId: string,
  issueId: string,
  payload: IssueUpdatePayload,
): Promise<IIssueDocument | undefined> => {
  const previousIssue = await IssueModel.findIssueByIdAndProjectAndWorkspace(
    issueId,
    projectId,
    workspaceId,
  )

  const issue = await IssueModel.updateIssueById(
    workspaceId,
    projectId,
    issueId,
    withTriage(payload),
  )

  if (previousIssue && issue) {
    // A resolved issue's next occurrence is a regression: it must not be throttled
    if (!previousIssue.resolved && issue.resolved) {
      resetOccurrenceThrottle(workspaceId, projectId, issue.componentHash)
        .catch(err => logger.error(err, '[ISSUE] Failed to reset issue occurrence throttle'))
    }
    sendTransitionAlerts(workspaceId, projectId, [{ before: previousIssue, after: issue }], false)
  }

  return issue
}

export const bulkUpdateIssues = async (
  workspaceId: string,
  projectId: string,
  filter: IssueBulkFilter,
  payload: IssueBulkUpdatePayload,
): Promise<IIssueDocument[]> => {
  const previousIssues = await IssueModel.findIssuesByBulkFilter(workspaceId, projectId, filter)

  const issues = await IssueModel.bulkUpdateIssues(
    workspaceId,
    projectId,
    filter,
    withTriage(payload),
  )

  // The end-user relation mirrors the issue's triage state; it reads only the fields it keeps
  await IssueEndUserModel.bulkUpdateIssuesEndUsersByIssue(
    workspaceId,
    projectId,
    filter,
    payload as Parameters<typeof IssueEndUserModel.bulkUpdateIssuesEndUsersByIssue>[3],
  )

  const issuesById = new Map(issues.map(issue => [issue._id.toString(), issue]))
  const changes = previousIssues.flatMap((before) => {
    const after = issuesById.get(String(before._id))
    return after ? [{ before, after }] : []
  })

  // A resolved issue's next occurrence is a regression: it must not be throttled
  const resolvedHashes = changes
    .filter(({ before, after }) => !before.resolved && after.resolved)
    .map(({ before }) => before.hash)
  if (resolvedHashes.length) {
    IssueOccurrenceThrottleCache.delMany(workspaceId, projectId, resolvedHashes)
      .catch(err => logger.error(err, '[ISSUE] Failed to reset issue occurrence throttle'))
  }

  sendTransitionAlerts(workspaceId, projectId, changes, true)

  return issues
}
