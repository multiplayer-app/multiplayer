import request from 'supertest'
import { faker } from '@faker-js/faker'
import {
  RoleModel,
  WorkspaceModel,
  WorkspaceUserModel,
} from '@multiplayer/models'
import { RoleType, WorkspaceUserStatus } from '@multiplayer/types'
import { app } from '../src/app'
import { API_PREFIX } from '../src/config'
import { Mock, Auth } from './helper'

// Regression: a member added to a workspace (e.g. by domain auto-join) with no project
// or team assignment, in a workspace whose memberProjectAccess.projectRoleId was never
// saved, saw every project but got 403 "Action is not allowed" on all of them.
describe('Member project access', () => {
  let workspace
  let project
  let defaultBranch
  let ownerCookie
  let memberCookie
  let defaultProjectRole
  let otherProjectRoleId
  let memberWorkspaceRole

  const getDefaultBranch = (cookie: string) => request(app)
    .get(`${API_PREFIX}/version/workspaces/${workspace._id}/projects/${project._id}/branches/default`)
    .set('Accept', 'application/json')
    .set('Cookie', [cookie])

  const updateMemberProjectAccess = (memberProjectAccess: object) => request(app)
    .patch(`${API_PREFIX}/workspaces/${workspace._id}`)
    .set('Accept', 'application/json')
    .set('Cookie', [ownerCookie])
    .send({ settings: { memberProjectAccess } })

  beforeAll(async () => {
    const { user: owner } = await Mock.user()
    const mockedWorkspace = await Mock.workspace(owner._id)
    workspace = mockedWorkspace.workspace

    const mockedProject = await Mock.project(workspace._id)
    project = mockedProject.project
    defaultBranch = mockedProject.defaultBranch

    defaultProjectRole = await RoleModel.findDefaultRole(RoleType.PROJECT)
    memberWorkspaceRole = await RoleModel.findDefaultRole(RoleType.WORKSPACE)
    const projectRoles = await RoleModel.getAllRoles(RoleType.PROJECT)
    otherProjectRoleId = projectRoles
      .find(role => !role._id.equals(defaultProjectRole._id))?._id

    const { user: member } = await Mock.user()
    const memberWorkspaceUser = await WorkspaceUserModel.createWorkspaceUser({
      user: member._id,
      workspace: workspace._id,
      status: WorkspaceUserStatus.ACTIVE,
      firstName: faker.person.firstName(),
      lastName: faker.person.lastName(),
      username: faker.internet.displayName(),
    })
    await WorkspaceModel.addUsers(workspace._id, [memberWorkspaceUser._id], memberWorkspaceRole._id)

    ownerCookie = await Auth.generateSession(owner._id)
    memberCookie = await Auth.generateSession(member._id)
  })

  test('workspace starts with memberProjectAccess enabled and no projectRoleId', async () => {
    const settings = await WorkspaceModel.getWorkspaceSettings(workspace._id)

    expect(settings?.memberProjectAccess?.enabled).toBe(true)
    expect(settings?.memberProjectAccess?.projectRoleId).toBeUndefined()
  })

  test('member inherits the default project role on unassigned projects', async () => {
    const { body } = await getDefaultBranch(memberCookie).expect(200)

    expect(body._id).toBe(defaultBranch._id.toString())
  })

  test('user session reports the same role access control enforces', async () => {
    const { body } = await request(app)
      .get(`${API_PREFIX}/auth/user-session`)
      .set('Accept', 'application/json')
      .set('Cookie', [memberCookie])
      .expect(200)

    const sessionWorkspace = body.sessions[0].workspaces
      .find(({ _id }) => _id.toString() === workspace._id.toString())
    const sessionProject = sessionWorkspace.projects
      .find(({ _id }) => _id.toString() === project._id.toString())

    expect(sessionProject.role).toBe(defaultProjectRole._id.toString())
  })

  test('rejects a projectRoleId that is not a project role', async () => {
    await updateMemberProjectAccess({
      enabled: true,
      projectRoleId: memberWorkspaceRole._id.toString(),
    }).expect(409)

    const settings = await WorkspaceModel.getWorkspaceSettings(workspace._id)
    expect(settings?.memberProjectAccess?.projectRoleId).toBeUndefined()
  })

  test('accepts a project role as projectRoleId', async () => {
    await updateMemberProjectAccess({
      enabled: true,
      projectRoleId: otherProjectRoleId.toString(),
    }).expect(200)

    const settings = await WorkspaceModel.getWorkspaceSettings(workspace._id)
    expect(settings?.memberProjectAccess?.projectRoleId?.toString())
      .toBe(otherProjectRoleId.toString())
  })

  test('disabling member project access removes implicit project access', async () => {
    await updateMemberProjectAccess({ enabled: false }).expect(200)

    await getDefaultBranch(memberCookie).expect(403)
  })
})
