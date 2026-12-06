import type { Request, Response, NextFunction } from 'express'
import {
  IssueModel,
  Config as ModelsConfig,
} from '@multiplayer/models'
import {
  MetricName,
  IssueGroupBy,
  MetricsGranularity,
} from '@multiplayer/types'
import { MetricsService } from '../../services'

const fieldMapping = {
  [IssueGroupBy.HASH]: 'issueHash',
  [IssueGroupBy.END_USER_HASH]: 'endUserHash',
  [IssueGroupBy.COMPONENT_HASH]: 'issueComponentHash',
  [IssueGroupBy.CUSTOM_HASH]: 'issueCustomHash',
  [IssueGroupBy.SESSION_ID]: 'sessionId',
  [IssueGroupBy.TITLE_HASH]: 'issueTitleHash',
}

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspaceId = req.params.workspaceId as string
    const projectId = req.params.projectId as string
    const {
      skip: _skip,
      limit: _limit,
      sortDirection: _sortDirection,
      sortKey: _sortKey,
      'metrics.from': metricsFrom,
      'metrics.to': metricsTo,
      'metrics.granularity': metricsGranularity,
      groupBy,
      includeSymptoms,
      ...filters
    } = req.query
    const groupByField = groupBy as IssueGroupBy || IssueGroupBy.COMPONENT_HASH
    // A lookup of known issues by their keys (an issue page, an alert's link) finds them even when
    // they are symptoms; only a listing leaves symptoms out unless asked for
    const isLookup = ['hash', 'titleHash', 'componentHash', 'customHash']
      .some(key => filters[key] !== undefined)
    const skip = 'skip' in req.query ? Number(req.query.skip) : 0
    const limit = 'limit' in req.query ? Number(req.query.limit) : ModelsConfig.LIMIT
    const sortDirection = 'sortDirection' in req.query ? Number(_sortDirection) : undefined
    const sortKey = 'sortKey' in req.query ? req.query.sortKey as string : undefined

    const fromTimeIso = metricsFrom
      ? new Date(String(metricsFrom)).toISOString()
      : new Date(new Date().getTime() - (24 * 60 * 60 * 1000)).toISOString()
    const toTimeIso = metricsTo
      ? new Date(String(metricsTo)).toISOString()
      : new Date().toISOString()
    const granularity = metricsGranularity
      ? String(metricsGranularity) as MetricsGranularity
      : MetricsGranularity.HOUR

    const issues = await IssueModel.findIssues(
      {
        workspace: workspaceId,
        project: projectId,
        archived: false,
        // An error that only surfaced another one is listed under its root cause
        excludeSymptoms: !includeSymptoms && !isLookup,
        ...(filters || {}),
      }, {
        skip,
        limit,
      },
      sortKey && sortDirection
        ? {
          sortKey,
          sortDirection,
        }
        : undefined,
      groupByField,
    )

    const issueFilterFields = (issues?.data || [])
      .map(issue => issue[groupByField])
      .filter(Boolean)

    let seriesByHash: Record<string, { time: string, value: number }[]> = {}

    if (issueFilterFields.length) {
      seriesByHash = await MetricsService.getMetricsByHash(
        {
          metricName: MetricName.ISSUE_RATE,
          workspaceId,
          projectId,
          [fieldMapping[groupByField]]: { $in: issueFilterFields },
        },
        new Date(fromTimeIso),
        new Date(toTimeIso),
        granularity,
        groupByField,
      )
    }

    issues.data = issues.data.map((issue) => ({
      ...issue,
      metrics: {
        [MetricName.ISSUE_RATE]: seriesByHash[issue[groupByField] as string] || [],
      },
    }))

    // TODO: add isThrottled flag
    // issue.isThrottled = issue.titleHash.startsWith(MULTIPLAYER_TRACE_SESSION_CACHE_PREFIX)

    return res.status(200).json(issues)
  } catch (err) {
    return next(err)
  }
}
