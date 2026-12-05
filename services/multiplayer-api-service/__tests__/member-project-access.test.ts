import request from 'supertest'
import { faker } from '@faker-js/faker'
import {
  ProjectModel,
  RoleModel,
  TeamModel,
  WorkspaceModel,
  WorkspaceUserModel,
} from '@multiplayer/models'
import { AccessControlContext } from '@multiplayer/auth'
import {
  ProjectBranchStatus,
  ProjectBranchType,
  RoleType,
  WorkspaceUserStatus,
} from '@multiplayer/types'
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
      .find(role => role.name === 'Admin' && !role._id.equals(defaultProjectRole._id))?._id
    expect(otherProjectRoleId).toBeTruthy()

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

// Edge cases. Own workspace, projects and members: shares no state with the suite above.
// Every state change goes through the API routes (they invalidate the cached access context),
// and every 403 is paired with a 200 on the same URL.
describe('Member project access: edge cases', () => {
  let workspace
  let projectA
  let projectB
  let foreignProject
  let ownerCookie
  let defaultProjectRole
  let viewOnlyProjectRole

  const addMember = async (workspaceId) => {
    const { user } = await Mock.user()
    const workspaceUser = await WorkspaceUserModel.createWorkspaceUser({
      user: user._id,
      workspace: workspaceId,
      status: WorkspaceUserStatus.ACTIVE,
      firstName: faker.person.firstName(),
      lastName: faker.person.lastName(),
      username: faker.internet.displayName(),
    })
    const memberWorkspaceRole = await RoleModel.findDefaultRole(RoleType.WORKSPACE)
    await WorkspaceModel.addUsers(workspaceId, [workspaceUser._id], memberWorkspaceRole._id)

    return { user, workspaceUser, cookie: await Auth.generateSession(user._id) }
  }

  const getDefaultBranch = (cookie: string, projectId, workspaceId = workspace._id) => request(app)
    .get(`${API_PREFIX}/version/workspaces/${workspaceId}/projects/${projectId}/branches/default`)
    .set('Accept', 'application/json')
    .set('Cookie', [cookie])

  const createBranch = (cookie: string, { project, defaultBranch }) => request(app)
    .post(`${API_PREFIX}/version/workspaces/${workspace._id}/projects/${project._id}/branches`)
    .set('Accept', 'application/json')
    .set('Cookie', [cookie])
    .send({
      name: faker.git.branch(),
      status: ProjectBranchStatus.IN_PROGRESS,
      type: ProjectBranchType.FEATURE,
      parentProjectBranch: defaultBranch._id,
    })

  const updateMemberProjectAccess = (memberProjectAccess: object) => request(app)
    .patch(`${API_PREFIX}/workspaces/${workspace._id}`)
    .set('Accept', 'application/json')
    .set('Cookie', [ownerCookie])
    .send({ settings: { memberProjectAccess } })

  // Project id -> role id, as the web app sees it
  const sessionProjectRoles = async (cookie: string) => {
    const { body } = await request(app)
      .get(`${API_PREFIX}/auth/user-session`)
      .set('Accept', 'application/json')
      .set('Cookie', [cookie])
      .expect(200)

    const sessionWorkspace = body.sessions[0].workspaces
      .find(({ _id }) => _id.toString() === workspace._id.toString())

    return Object.fromEntries(sessionWorkspace.projects.map(({ _id, role }) => [_id.toString(), role]))
  }

  beforeAll(async () => {
    const { user: owner } = await Mock.user()
    workspace = (await Mock.workspace(owner._id)).workspace
    projectA = await Mock.project(workspace._id)
    projectB = await Mock.project(workspace._id)
    ownerCookie = await Auth.generateSession(owner._id)

    const { user: foreignOwner } = await Mock.user()
    const foreignWorkspace = (await Mock.workspace(foreignOwner._id)).workspace
    foreignProject = (await Mock.project(foreignWorkspace._id)).project

    defaultProjectRole = await RoleModel.findDefaultRole(RoleType.PROJECT)
    // Mock.roles(), as in seed-roles; also required by project creation
    viewOnlyProjectRole = await RoleModel.findReadOnlyRole(RoleType.PROJECT)
    expect(viewOnlyProjectRole).toBeTruthy()
  })

  beforeEach(async () => {
    // Back to the production default: enabled, projectRoleId never saved. The API cannot unset
    // projectRoleId, so reset through the model and invalidate like the routes do.
    await WorkspaceModel.updateOne(
      { _id: workspace._id },
      { $set: { 'settings.memberProjectAccess': { enabled: true } } },
    )
    await AccessControlContext.invalidateContext({ workspaceId: workspace._id.toString() })
  })

  test('the implicit role is what is enforced: View only can read but not write', async () => {
    const member = await addMember(workspace._id)

    await createBranch(member.cookie, projectA).expect(200)

    await updateMemberProjectAccess({ projectRoleId: viewOnlyProjectRole._id.toString() }).expect(200)

    await getDefaultBranch(member.cookie, projectA.project._id).expect(200)
    await createBranch(member.cookie, projectA).expect(403)
    await createBranch(ownerCookie, projectA).expect(200)
    expect((await sessionProjectRoles(member.cookie))[projectA.project._id.toString()])
      .toBe(viewOnlyProjectRole._id.toString())
  })

  test('a project created after the member\'s first request is accessible at once', async () => {
    const member = await addMember(workspace._id)
    // Warms the member's cached access context
    await getDefaultBranch(member.cookie, projectA.project._id).expect(200)

    const { body: newProject } = await request(app)
      .post(`${API_PREFIX}/workspaces/${workspace._id}/projects`)
      .set('Accept', 'application/json')
      .set('Cookie', [ownerCookie])
      .send({ name: faker.commerce.productName() })
      .expect(200)

    await getDefaultBranch(member.cookie, newProject._id).expect(200)
    expect((await sessionProjectRoles(member.cookie))[newProject._id.toString()])
      .toBe(defaultProjectRole._id.toString())
  })

  test('an explicit assignment keeps its role and is not widened by the implicit default', async () => {
    const member = await addMember(workspace._id)
    await ProjectModel.addUsers(projectA.project._id, [member.workspaceUser._id], viewOnlyProjectRole._id)
    // What POST /projects/:projectId/users does after adding the user
    await AccessControlContext.invalidateContext({
      workspaceId: workspace._id.toString(),
      userId: member.user._id.toString(),
    })

    const roles = await sessionProjectRoles(member.cookie)
    expect(roles[projectA.project._id.toString()]).toBe(viewOnlyProjectRole._id.toString())
    expect(roles[projectB.project._id.toString()]).toBe(defaultProjectRole._id.toString())

    await createBranch(member.cookie, projectA).expect(403)
    await createBranch(member.cookie, projectB).expect(200)
  })

  test('a team assignment keeps its role; teams the member is not in do not block implicit access', async () => {
    const member = await addMember(workspace._id)
    const other = await addMember(workspace._id)
    await TeamModel.createTeam({
      workspace: workspace._id,
      name: faker.company.name(),
      projects: [projectA.project._id],
      users: [{ workspaceUser: member.workspaceUser._id, role: viewOnlyProjectRole._id }],
    })
    // Not the member's team: its project must still be reachable through member project access
    await TeamModel.createTeam({
      workspace: workspace._id,
      name: faker.company.name(),
      projects: [projectB.project._id],
      users: [{ workspaceUser: other.workspaceUser._id, role: viewOnlyProjectRole._id }],
    })
    // What the team routes do after changing membership
    await AccessControlContext.invalidateContext({ workspaceId: workspace._id.toString() })

    // Team projects are reported through session teams, not as implicit projects
    const roles = await sessionProjectRoles(member.cookie)
    expect(roles[projectA.project._id.toString()]).toBeUndefined()
    expect(roles[projectB.project._id.toString()]).toBe(defaultProjectRole._id.toString())

    // Uncached and then cached access context
    await createBranch(member.cookie, projectA).expect(403)
    await getDefaultBranch(member.cookie, projectA.project._id).expect(200)
    await createBranch(member.cookie, projectB).expect(200)
  })

  test('disabling member project access keeps explicit assignments and owner access', async () => {
    const member = await addMember(workspace._id)
    await ProjectModel.addUsers(projectA.project._id, [member.workspaceUser._id], defaultProjectRole._id)
    await AccessControlContext.invalidateContext({
      workspaceId: workspace._id.toString(),
      userId: member.user._id.toString(),
    })
    await getDefaultBranch(member.cookie, projectB.project._id).expect(200)

    await updateMemberProjectAccess({ enabled: false }).expect(200)

    await getDefaultBranch(member.cookie, projectA.project._id).expect(200)
    await getDefaultBranch(member.cookie, projectB.project._id).expect(403)
    expect(Object.keys(await sessionProjectRoles(member.cookie)))
      .toEqual([projectA.project._id.toString()])

    await getDefaultBranch(ownerCookie, projectB.project._id).expect(200)
  })

  test('re-enabling restores implicit access with the previously saved projectRoleId', async () => {
    const member = await addMember(workspace._id)
    await updateMemberProjectAccess({ projectRoleId: viewOnlyProjectRole._id.toString() }).expect(200)
    await updateMemberProjectAccess({ enabled: false }).expect(200)

    // Partial settings updates must not drop the saved role
    const settings = await WorkspaceModel.getWorkspaceSettings(workspace._id)
    expect(settings?.memberProjectAccess?.projectRoleId?.toString()).toBe(viewOnlyProjectRole._id.toString())
    await getDefaultBranch(member.cookie, projectB.project._id).expect(403)

    await updateMemberProjectAccess({ enabled: true }).expect(200)

    await getDefaultBranch(member.cookie, projectB.project._id).expect(200)
    await createBranch(member.cookie, projectB).expect(403)
  })

  test('rejects a projectRoleId that does not exist and keeps the current setting', async () => {
    await updateMemberProjectAccess({ projectRoleId: faker.database.mongodbObjectId() }).expect(409)

    const settings = await WorkspaceModel.getWorkspaceSettings(workspace._id)
    expect(settings?.memberProjectAccess?.projectRoleId).toBeUndefined()
  })

  test('implicit access does not reach projects of another workspace', async () => {
    const member = await addMember(workspace._id)

    await getDefaultBranch(member.cookie, projectA.project._id).expect(200)
    // Another workspace's project addressed through the member's own workspace
    await getDefaultBranch(member.cookie, foreignProject._id).expect(403)
    // The other workspace itself
    await getDefaultBranch(member.cookie, foreignProject._id, foreignProject.workspace).expect(403)
  })
})
