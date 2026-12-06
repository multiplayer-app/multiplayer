import type { Request, Response, NextFunction } from 'express'
import { IssueUpdateService } from '../../services'

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspaceId = req.params.workspaceId as string
    const projectId = req.params.projectId as string
    const {
      filter,
      payload,
    } = req.body

    // The same transitions as a single update: alerts and the regression throttle reset
    const issues = await IssueUpdateService.bulkUpdateIssues(
      workspaceId,
      projectId,
      filter,
      payload,
    )

    return res.status(200).json(issues.map(issue => issue.toObject()))
  } catch (err) {
    return next(err)
  }
}
