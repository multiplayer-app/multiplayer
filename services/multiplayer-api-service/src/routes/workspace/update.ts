import type { Request, Response, NextFunction } from 'express'
import { InvalidArgumentError } from 'restify-errors'
import { RoleModel, WorkspaceModel } from '@multiplayer/models'
import { AccessControlContext } from '@multiplayer/auth'
import { ErrorMessage, RoleType } from '@multiplayer/types'

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspaceId = req.params.workspaceId as string
    const payload = req.body

    // resolveMemberProjectRoleId fails closed on anything that is not a PROJECT role,
    // which would silently strip every member's implicit project access.
    const projectRoleId = payload.settings?.memberProjectAccess?.projectRoleId

    if (
      projectRoleId
      && !(await RoleModel.findRoleById(projectRoleId, RoleType.PROJECT))
    ) {
      throw new InvalidArgumentError(ErrorMessage.ROLE_NOT_FOUND)
    }

    const workspace = await WorkspaceModel.updateWorkspaceById(workspaceId, payload)

    await AccessControlContext.invalidateContext({
      workspaceId,
    })

    return res.status(200).json(workspace)
  } catch (err) {
    return next(err)
  }
}
