import { IIssue } from '@multiplayer/types'
import logger from '@multiplayer/logger'
import {
  ProjectService,
  IntegrationService,
} from '../services'
import { getSkipReason, type IssueRawValues } from './issue-filter.lib'

export const shouldCreateIssue = async (
  issue: IIssue,
  integrationId: string,
  raw: IssueRawValues = {},
): Promise<boolean> => {
  const integration = await IntegrationService.getIntegrationById(integrationId)

  const autoCreateIssues = !!integration?.otel?.autoCreateIssues

  if (!autoCreateIssues) {
    return false
  }

  const project = await ProjectService.getProject(issue.project)

  const skipReason = getSkipReason(issue, project?.settings?.issue, raw)

  if (skipReason) {
    logger.debug(
      {
        category: issue.category,
        titleHash: issue.titleHash,
        skipReason,
      },
      '[ISSUE_SETTINGS_LIB] Error span is not an issue',
    )
  }

  return !skipReason
}
