jest.mock('@multiplayer/redis', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    deleteByPattern: jest.fn(),
    connect: jest.fn(),
  },
}))

// Only the model layer is mocked: UserSessionHelper (session augmentation), buildUserContext,
// buildTokenContext and the ProjectBranch access entity run for real, so the
// session -> context -> authorization chain is exercised end to end.
jest.mock('@multiplayer/models', () => ({
  UserModel: { getUserSession: jest.fn() },
  WorkspaceModel: { getWorkspaceSettings: jest.fn() },
  ProjectModel: {
    getProjectsBasicInWorkspace: jest.fn(),
    getProjectIdsInWorkspace: jest.fn(),
  },
  ProjectBranchModel: { findProjectBranch: jest.fn() },
  IntegrationModel: {},
  EntityModel: {},
  RoleModel: {},
  AccountModel: {},
  WorkspaceUserModel: {},
}))

jest.mock('@multiplayer/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() },
}))

import redis from '@multiplayer/redis'
import {
  UserModel,
  WorkspaceModel,
  ProjectModel,
} from '@multiplayer/models'
import {
  RoleType,
  RoleAccessAction,
  RoleProjectPermissionEntity,
  TokenTypeEnum,
  OauthTokenType,
} from '@multiplayer/types'
import {
  roles,
  resolveMemberProjectRoleId,
  getProjectAggregatedEntityAccessActions,
} from '../src/access-control/role'
import { buildUserContext, buildTokenContext } from '../src/access-control/context'
import { ProjectBranch } from '../src/access-control/entities/project-branch'
import { get as getUserSessions } from '../src/helpers/user-session.helper'

const makeId = (char: string) => char.repeat(24)

const USER_ID = makeId('1')
const WORKSPACE_ID = makeId('2')
const PROJECT_ID = makeId('3')
const OTHER_PROJECT_ID = makeId('5')
const TEAM_ID = makeId('6')
const OTHER_WORKSPACE_ID = makeId('7')
const MEMBER_ROLE_ID = makeId('a')
const VIEW_ONLY_ROLE_ID = makeId('b')
const WORKSPACE_MEMBER_ROLE_ID = makeId('c')

const makeRole = (
  id: string,
  options: {
    default?: boolean
    permissions?: { entity: string; access: RoleAccessAction[] }[]
  } = {},
) => ({
  _id: { toString: () => id, equals: (other: any) => other?.toString() === id },
  default: options.default ?? false,
  permissions: options.permissions ?? [],
  toObject: function () { return this },
})

const memberProjectRole = makeRole(MEMBER_ROLE_ID, {
  default: true,
  permissions: [{
    entity: RoleProjectPermissionEntity.PROJECT_BRANCH,
    access: [RoleAccessAction.READ, RoleAccessAction.CREATE],
  }],
})

const viewOnlyProjectRole = makeRole(VIEW_ONLY_ROLE_ID, {
  permissions: [{
    entity: RoleProjectPermissionEntity.PROJECT_BRANCH,
    access: [RoleAccessAction.READ],
  }],
})

type SessionProject = { _id: string, name: string, role?: string }
type SessionTeam = { _id: string, projects: string[], role: string }

const makeWorkspaceSession = (
  workspaceId: string,
  {
    projects = [],
    teams = [],
    workspaceOwner = false,
    workspaceAdmin = false,
  }: {
    projects?: SessionProject[]
    teams?: SessionTeam[]
    workspaceOwner?: boolean
    workspaceAdmin?: boolean
  } = {},
) => ({
  _id: workspaceId,
  user: {
    workspaceUser: makeId('4'),
    role: WORKSPACE_MEMBER_ROLE_ID,
    workspaceOwner,
    workspaceAdmin,
  },
  teams,
  projects,
})

const makeSession = (workspaces: ReturnType<typeof makeWorkspaceSession>[]) => ({
  _id: USER_ID,
  superadmin: false,
  workspaces,
})

const mockSession = (options: Parameters<typeof makeWorkspaceSession>[1] = {}) => {
  (UserModel.getUserSession as jest.Mock).mockResolvedValue([
    makeSession([makeWorkspaceSession(WORKSPACE_ID, options)]),
  ])
}

const mockSettings = (memberProjectAccess?: { enabled?: boolean, projectRoleId?: string }) => {
  (WorkspaceModel.getWorkspaceSettings as jest.Mock).mockResolvedValue(
    memberProjectAccess ? { memberProjectAccess } : undefined,
  )
}

const mockWorkspaceProjects = (projectIds: string[]) => {
  (ProjectModel.getProjectsBasicInWorkspace as jest.Mock).mockResolvedValue(
    projectIds.map(_id => ({ _id, name: `Project ${_id[0]}` })),
  )
  ;(ProjectModel.getProjectIdsInWorkspace as jest.Mock).mockResolvedValue(
    projectIds.map(_id => ({ _id })),
  )
}

// Runs the real project-level authorization (what `authorize({ entity: PROJECT_BRANCH })`
// does for GET/POST .../projects/:projectId/branches) against a built context.
const can = (context: any, action: RoleAccessAction, projectId = PROJECT_ID) =>
  new ProjectBranch({
    session: { current: USER_ID },
    params: { workspaceId: WORKSPACE_ID, projectId },
    query: {},
    body: {},
    bulk: false,
    context,
  } as any).ability(action)

const rolesOf = (context: any, projectId: string) =>
  context.projects.find(project => project.projectId === projectId)?.projectRoleIds

beforeEach(() => {
  jest.clearAllMocks()

  roles[RoleType.WORKSPACE] = []
  roles[RoleType.PROJECT] = [memberProjectRole, viewOnlyProjectRole] as any
  roles[RoleType.ACCOUNT] = []
  roles[RoleType.PUBLIC_SHARE] = []

  ;(redis.get as jest.Mock).mockResolvedValue(undefined)
  mockWorkspaceProjects([PROJECT_ID])
})

describe('resolveMemberProjectRoleId', () => {
  test('unset projectRoleId inherits the default project role', () => {
    expect(resolveMemberProjectRoleId({ memberProjectAccess: { enabled: true } }))
      .toBe(MEMBER_ROLE_ID)
  })

  test('missing settings inherit the default project role (schema default is enabled)', () => {
    expect(resolveMemberProjectRoleId(undefined)).toBe(MEMBER_ROLE_ID)
  })

  test('explicit projectRoleId wins over the default', () => {
    expect(resolveMemberProjectRoleId({
      memberProjectAccess: { enabled: true, projectRoleId: VIEW_ONLY_ROLE_ID },
    })).toBe(VIEW_ONLY_ROLE_ID)
  })

  test('disabled member project access resolves to nothing', () => {
    expect(resolveMemberProjectRoleId({
      memberProjectAccess: { enabled: false, projectRoleId: VIEW_ONLY_ROLE_ID },
    })).toBeUndefined()
  })

  test('projectRoleId that is not a project role fails closed', () => {
    expect(resolveMemberProjectRoleId({
      memberProjectAccess: { enabled: true, projectRoleId: WORKSPACE_MEMBER_ROLE_ID },
    })).toBeUndefined()
  })

  test('no default project role loaded fails closed', () => {
    roles[RoleType.PROJECT] = [viewOnlyProjectRole] as any

    expect(resolveMemberProjectRoleId({ memberProjectAccess: { enabled: true } }))
      .toBeUndefined()
  })

  test('ObjectId-like projectRoleId (as stored by mongoose) is accepted', () => {
    const storedId = { toString: () => VIEW_ONLY_ROLE_ID }

    expect(resolveMemberProjectRoleId({
      memberProjectAccess: { enabled: true, projectRoleId: storedId as any },
    })).toBe(VIEW_ONLY_ROLE_ID)
  })
})

describe('member project access: session and access context', () => {
  test('member with no assignments gets the default role on unassigned projects', async () => {
    // Production shape: schema default, projectRoleId never saved
    mockSettings({ enabled: true })
    mockSession()

    const [session] = await getUserSessions([USER_ID], [WORKSPACE_ID])

    expect(session.workspaces[0].projects).toEqual([
      expect.objectContaining({ _id: PROJECT_ID, role: MEMBER_ROLE_ID }),
    ])

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([
      { projectId: PROJECT_ID, projectRoleIds: [MEMBER_ROLE_ID] },
    ])

    const branchAccess = await getProjectAggregatedEntityAccessActions(
      context.projects[0].projectRoleIds,
      RoleProjectPermissionEntity.PROJECT_BRANCH,
    )

    expect(branchAccess).toContain(RoleAccessAction.READ)
  })

  test('explicit project assignment takes precedence over the default role', async () => {
    mockSettings({ enabled: true })
    mockSession({ projects: [{ _id: PROJECT_ID, name: 'Main project', role: VIEW_ONLY_ROLE_ID }] })

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([
      { projectId: PROJECT_ID, projectRoleIds: [VIEW_ONLY_ROLE_ID] },
    ])
  })

  test('team assignment takes precedence over the default role; other projects get the default', async () => {
    mockSettings({ enabled: true })
    mockWorkspaceProjects([PROJECT_ID, OTHER_PROJECT_ID])
    mockSession({ teams: [{ _id: TEAM_ID, projects: [PROJECT_ID], role: VIEW_ONLY_ROLE_ID }] })

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(rolesOf(context, PROJECT_ID)).toEqual([VIEW_ONLY_ROLE_ID])
    expect(rolesOf(context, OTHER_PROJECT_ID)).toEqual([MEMBER_ROLE_ID])
  })

  test('team and direct assignments on the same project are combined, without the default', async () => {
    const elevatedRoleId = makeId('d')
    roles[RoleType.PROJECT] = [...roles[RoleType.PROJECT], makeRole(elevatedRoleId)] as any
    mockSettings({ enabled: true })
    mockSession({
      teams: [{ _id: TEAM_ID, projects: [PROJECT_ID], role: VIEW_ONLY_ROLE_ID }],
      projects: [{ _id: PROJECT_ID, name: 'Main project', role: elevatedRoleId }],
    })

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(rolesOf(context, PROJECT_ID)).toHaveLength(2)
    expect(rolesOf(context, PROJECT_ID)).toEqual(
      expect.arrayContaining([VIEW_ONLY_ROLE_ID, elevatedRoleId]),
    )
  })

  test('disabled member project access keeps explicit assignments only', async () => {
    mockSettings({ enabled: false })
    mockWorkspaceProjects([PROJECT_ID, OTHER_PROJECT_ID])
    mockSession({ projects: [{ _id: PROJECT_ID, name: 'Main project', role: VIEW_ONLY_ROLE_ID }] })

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([
      { projectId: PROJECT_ID, projectRoleIds: [VIEW_ONLY_ROLE_ID] },
    ])
  })

  test('disabled member project access grants no implicit projects', async () => {
    mockSettings({ enabled: false })
    mockSession()

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([])
    expect(ProjectModel.getProjectsBasicInWorkspace).not.toHaveBeenCalled()
  })

  test('workspace without projects yields an empty context', async () => {
    mockSettings({ enabled: true })
    mockWorkspaceProjects([])
    mockSession()

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([])
  })

  test('unresolvable projectRoleId grants no implicit projects instead of an empty role set', async () => {
    mockSettings({ enabled: true, projectRoleId: WORKSPACE_MEMBER_ROLE_ID })
    mockSession()

    const [session] = await getUserSessions([USER_ID], [WORKSPACE_ID])
    expect(session.workspaces[0].projects).toEqual([])

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)
    expect(context.projects).toEqual([])
  })

  test('roles not loaded into memory grants no implicit projects', async () => {
    roles[RoleType.PROJECT] = []
    mockSettings({ enabled: true })
    mockSession()

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([])
  })
})

describe('member project access: project-level authorization', () => {
  test('implicit default role allows what the default role grants', async () => {
    mockSettings({ enabled: true })
    mockSession()

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    await expect(can(context, RoleAccessAction.READ)).resolves.toBe(true)
    await expect(can(context, RoleAccessAction.CREATE)).resolves.toBe(true)
  })

  test('implicit view-only default role cannot create', async () => {
    mockSettings({ enabled: true, projectRoleId: VIEW_ONLY_ROLE_ID })
    mockSession()

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    await expect(can(context, RoleAccessAction.READ)).resolves.toBe(true)
    await expect(can(context, RoleAccessAction.CREATE)).resolves.toBe(false)
  })

  test('view-only team assignment is not widened by the default role', async () => {
    mockSettings({ enabled: true })
    mockSession({ teams: [{ _id: TEAM_ID, projects: [PROJECT_ID], role: VIEW_ONLY_ROLE_ID }] })

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    await expect(can(context, RoleAccessAction.READ)).resolves.toBe(true)
    await expect(can(context, RoleAccessAction.CREATE)).resolves.toBe(false)
  })

  test('project outside the context is rejected', async () => {
    mockSettings({ enabled: false })
    mockSession()

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    await expect(can(context, RoleAccessAction.READ)).rejects.toThrow('No access to project')
  })

  test('a project with an empty role set denies everything (the original 403)', async () => {
    const context = {
      workspaceOwner: false,
      workspaceAdmin: false,
      superadmin: false,
      workspaceId: WORKSPACE_ID,
      projects: [{ projectId: PROJECT_ID, projectRoleIds: [] }],
      teams: [],
    }

    await expect(can(context, RoleAccessAction.READ)).resolves.toBe(false)
  })
})

describe('member project access: user session cache', () => {
  test('implicit projects are added on a cache hit but never written into the cached session', async () => {
    mockSettings({ enabled: true })
    const cachedSession = makeSession([makeWorkspaceSession(WORKSPACE_ID)])
    ;(redis.get as jest.Mock).mockResolvedValue(cachedSession)

    const [session] = await getUserSessions([USER_ID])

    expect(UserModel.getUserSession).not.toHaveBeenCalled()
    expect(session.workspaces[0].projects).toEqual([
      expect.objectContaining({ _id: PROJECT_ID, role: MEMBER_ROLE_ID }),
    ])
    expect(cachedSession.workspaces[0].projects).toEqual([])
  })

  test('on a cache miss the raw session is cached, so settings changes apply immediately', async () => {
    mockSettings({ enabled: true })
    mockSession()

    const [session] = await getUserSessions([USER_ID])

    expect(session.workspaces[0].projects).toHaveLength(1)
    expect(redis.set).toHaveBeenCalledTimes(1)
    const [, cached] = (redis.set as jest.Mock).mock.calls[0]
    expect(cached.workspaces[0].projects).toEqual([])
  })

  test('each workspace in a session uses its own settings', async () => {
    const otherProjectId = makeId('8')
    ;(WorkspaceModel.getWorkspaceSettings as jest.Mock).mockImplementation(async id => (
      id === WORKSPACE_ID
        ? { memberProjectAccess: { enabled: true } }
        : { memberProjectAccess: { enabled: false } }
    ))
    ;(ProjectModel.getProjectsBasicInWorkspace as jest.Mock).mockImplementation(async id => (
      id === WORKSPACE_ID
        ? [{ _id: PROJECT_ID, name: 'Main project' }]
        : [{ _id: otherProjectId, name: 'Other workspace project' }]
    ))
    ;(UserModel.getUserSession as jest.Mock).mockResolvedValue([makeSession([
      makeWorkspaceSession(WORKSPACE_ID),
      makeWorkspaceSession(OTHER_WORKSPACE_ID),
    ])])

    const [session] = await getUserSessions([USER_ID])
    const byId = Object.fromEntries(session.workspaces.map(workspace => [workspace._id, workspace]))

    expect(byId[WORKSPACE_ID].projects).toEqual([
      expect.objectContaining({ _id: PROJECT_ID, role: MEMBER_ROLE_ID }),
    ])
    expect(byId[OTHER_WORKSPACE_ID].projects).toEqual([])
  })
})

describe('member project access: OAuth token contexts', () => {
  const makeToken = (meta: object) => ({
    type: TokenTypeEnum.OAUTH_ACCESS_TOKEN,
    user: USER_ID,
    meta,
  }) as any

  test('personal token inherits implicit projects with the default role', async () => {
    mockSettings({ enabled: true })
    mockSession()

    const context = await buildTokenContext(
      makeToken({ oauthTokenType: OauthTokenType.PERSONAL }),
      WORKSPACE_ID,
    )

    expect(context.projects).toEqual([
      { projectId: PROJECT_ID, projectRoleIds: [MEMBER_ROLE_ID] },
    ])
  })

  test('project token on an implicit project is limited to its scopes', async () => {
    mockSettings({ enabled: true })
    mockSession()

    const context = await buildTokenContext(makeToken({
      oauthTokenType: OauthTokenType.PROJECT,
      workspace: WORKSPACE_ID,
      project: PROJECT_ID,
      scopes: [`${RoleProjectPermissionEntity.PROJECT_BRANCH}:${RoleAccessAction.READ}`],
    }), WORKSPACE_ID)

    await expect(can(context, RoleAccessAction.READ)).resolves.toBe(true)
    await expect(can(context, RoleAccessAction.CREATE)).resolves.toBe(false)
  })

  test('project token for a project the user cannot access is rejected', async () => {
    mockSettings({ enabled: false })
    mockSession()

    await expect(buildTokenContext(makeToken({
      oauthTokenType: OauthTokenType.PROJECT,
      workspace: WORKSPACE_ID,
      project: PROJECT_ID,
      scopes: [],
    }), WORKSPACE_ID)).rejects.toThrow('Invalid api key')
  })
})
