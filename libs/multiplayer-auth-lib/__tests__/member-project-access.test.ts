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

// Only the model layer is mocked: UserSessionHelper (session augmentation) and
// buildUserContext run for real, so the session -> context coupling is exercised.
jest.mock('@multiplayer/models', () => ({
  UserModel: { getUserSession: jest.fn() },
  WorkspaceModel: { getWorkspaceSettings: jest.fn() },
  ProjectModel: {
    getProjectsBasicInWorkspace: jest.fn(),
    getProjectIdsInWorkspace: jest.fn(),
  },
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

import {
  UserModel,
  WorkspaceModel,
  ProjectModel,
} from '@multiplayer/models'
import {
  RoleType,
  RoleAccessAction,
  RoleProjectPermissionEntity,
} from '@multiplayer/types'
import {
  roles,
  resolveMemberProjectRoleId,
  getProjectAggregatedEntityAccessActions,
} from '../src/access-control/role'
import { buildUserContext } from '../src/access-control/context'
import { get as getUserSessions } from '../src/helpers/user-session.helper'

const makeId = (char: string) => char.repeat(24)

const USER_ID = makeId('1')
const WORKSPACE_ID = makeId('2')
const PROJECT_ID = makeId('3')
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

const mockMemberSession = (
  projects: { _id: string, name: string, role: string }[] = [],
) => {
  (UserModel.getUserSession as jest.Mock).mockResolvedValue([{
    _id: USER_ID,
    superadmin: false,
    workspaces: [{
      _id: WORKSPACE_ID,
      user: {
        workspaceUser: makeId('4'),
        role: WORKSPACE_MEMBER_ROLE_ID,
        workspaceOwner: false,
        workspaceAdmin: false,
      },
      teams: [],
      projects,
    }],
  }])
}

const mockSettings = (memberProjectAccess?: { enabled?: boolean, projectRoleId?: string }) => {
  (WorkspaceModel.getWorkspaceSettings as jest.Mock).mockResolvedValue(
    memberProjectAccess ? { memberProjectAccess } : undefined,
  )
}

beforeEach(() => {
  jest.clearAllMocks()

  roles[RoleType.WORKSPACE] = []
  roles[RoleType.PROJECT] = [memberProjectRole, viewOnlyProjectRole] as any
  roles[RoleType.ACCOUNT] = []
  roles[RoleType.PUBLIC_SHARE] = []

  ;(ProjectModel.getProjectsBasicInWorkspace as jest.Mock).mockResolvedValue([
    { _id: PROJECT_ID, name: 'Main project' },
  ])
  ;(ProjectModel.getProjectIdsInWorkspace as jest.Mock).mockResolvedValue([
    { _id: PROJECT_ID },
  ])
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
})

describe('member project access: session and access context', () => {
  test('member with no assignments gets the default role on unassigned projects', async () => {
    // Production shape: schema default, projectRoleId never saved
    mockSettings({ enabled: true })
    mockMemberSession()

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
    mockMemberSession([{ _id: PROJECT_ID, name: 'Main project', role: VIEW_ONLY_ROLE_ID }])

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([
      { projectId: PROJECT_ID, projectRoleIds: [VIEW_ONLY_ROLE_ID] },
    ])
  })

  test('disabled member project access grants no implicit projects', async () => {
    mockSettings({ enabled: false })
    mockMemberSession()

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)

    expect(context.projects).toEqual([])
    expect(ProjectModel.getProjectsBasicInWorkspace).not.toHaveBeenCalled()
  })

  test('unresolvable projectRoleId grants no implicit projects instead of an empty role set', async () => {
    mockSettings({ enabled: true, projectRoleId: WORKSPACE_MEMBER_ROLE_ID })
    mockMemberSession()

    const [session] = await getUserSessions([USER_ID], [WORKSPACE_ID])
    expect(session.workspaces[0].projects).toEqual([])

    const context = await buildUserContext(USER_ID, WORKSPACE_ID)
    expect(context.projects).toEqual([])
  })
})
