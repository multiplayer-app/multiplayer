// Components and environments radar sees in traffic are added to the project's catalog by a
// pass that storing such a detection triggers. What is pending is read from the detections
// collection: nothing is queued, and nothing waits on a Redis key-expired event.
import mongo, { ObjectId } from '@multiplayer/mongo'
import redis from '@multiplayer/redis'
import { RadarDetectionModel } from '@multiplayer/models'
import { RadarDetectionSource, RadarDetectionType, type IRadarDetection } from '@multiplayer/types'
import {
  DetectionApplyService,
  EntityService,
  InternalVersionService,
  ProjectBranchService,
  RadarDetectionService,
} from '../src/services'
import { RadarDetectionLib } from '../src/libs'

const WORKSPACE_ID = new ObjectId().toString()
const BRANCH_ID = new ObjectId().toString()
let projectId: string

const observed = (type: RadarDetectionType, name: string): IRadarDetection => {
  const detection = {
    Sign: RadarDetectionSource.RADAR,
    workspaceId: WORKSPACE_ID,
    projectId,
    type,
    ...type === RadarDetectionType.ENVIRONMENT ? { environmentName: name } : { componentName: name },
    Timestamp: new Date(),
  } as Omit<IRadarDetection, 'id' | 'collapse_id'>

  return {
    ...detection,
    id: RadarDetectionLib.getDetectionId(detection),
    collapse_id: RadarDetectionLib.getDetectionCollapseId(RadarDetectionSource.RADAR, detection),
  }
}

// What a trace does: store its detections, then have the pending ones added
const see = async (...detections: IRadarDetection[]) => {
  await RadarDetectionService.createDetections(detections)
  await DetectionApplyService.applyIfNotDocumented(WORKSPACE_ID, projectId, detections)
}

const stored = (detection: IRadarDetection) => RadarDetectionModel
  .findOne({ id: detection.id })
  .select('+applyRetryAt +applyAttempts')
  .lean() as Promise<any>

const listed = async () => {
  const rows = await RadarDetectionService.listRadarDetectionsWithSign(
    { workspaceId: WORKSPACE_ID, projectId },
    undefined,
    undefined,
    false,
  )

  return Object.fromEntries(rows.map((row: any) => [row.componentName || row.environmentName, row.Sign]))
}

let createEntity: jest.SpyInstance

beforeAll(async () => {
  await mongo.connect()
  await redis.connect()
})

afterAll(async () => {
  await RadarDetectionModel.deleteMany({ workspaceId: WORKSPACE_ID })
  await redis.disconnect()
  await mongo.disconnect()
})

beforeEach(() => {
  projectId = new ObjectId().toString()
  jest.spyOn(ProjectBranchService, 'getDefaultProjectBranchIdByProjectId').mockResolvedValue(BRANCH_ID)
  createEntity = jest.spyOn(InternalVersionService.prototype, 'createEntity')
    .mockImplementation(async ({ payload }: any) => ({
      entity: { entityId: new ObjectId(), key: payload.key, keyAliases: [], tags: [] },
    }) as any)
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('a component or environment seen in traffic', () => {
  it('is added to the catalog and listed as being there, with the entity a click opens', async () => {
    const service = observed(RadarDetectionType.SERVICE, 'billing-service')
    const environment = observed(RadarDetectionType.ENVIRONMENT, 'prod')

    await see(service, environment)

    expect(createEntity.mock.calls.map(([args]) => args).sort((a, b) => a.payload.type.localeCompare(b.payload.type))).toEqual([
      {
        workspaceId: WORKSPACE_ID,
        projectId,
        branchId: BRANCH_ID,
        payload: { key: 'prod', type: 'environment', path: '/', archived: false },
      },
      {
        workspaceId: WORKSPACE_ID,
        projectId,
        branchId: BRANCH_ID,
        payload: { key: 'billing-service', type: 'platform_component', path: '/', archived: false, hostnames: [] },
      },
    ])
    expect(await listed()).toEqual({
      'billing-service': RadarDetectionSource.SYNCED,
      prod: RadarDetectionSource.SYNCED,
    })
    expect((await stored(service)).entityId).toMatch(/^[0-9a-f]{24}$/)
    expect((await stored(environment)).entityId).toMatch(/^[0-9a-f]{24}$/)
  })

  it('costs one indexed read, and no lock, once it is in the catalog', async () => {
    const service = observed(RadarDetectionType.SERVICE, 'billing-service')
    await see(service)
    createEntity.mockClear()
    const lock = jest.spyOn(redis, 'lockKey')

    await see(service)

    expect(createEntity).not.toHaveBeenCalled()
    expect(lock).not.toHaveBeenCalled()
  })

  it('is linked to the catalog entity that has its name, not added twice', async () => {
    const entityId = new ObjectId()
    jest.spyOn(EntityService, 'getComponentsByKeys').mockResolvedValue([
      { entityId, key: 'billing-service', keyAliases: ['billing'], tags: [] },
    ] as any)
    const service = observed(RadarDetectionType.SERVICE, 'billing-service')

    await see(service)

    expect(createEntity).not.toHaveBeenCalled()
    expect((await stored(service)).entityId).toBe(entityId.toString())
    expect((await listed())['billing-service']).toBe(RadarDetectionSource.SYNCED)
  })

  it('is added along with everything else pending in the project', async () => {
    const earlier = [
      observed(RadarDetectionType.SERVICE, 'auth-service'),
      observed(RadarDetectionType.ENVIRONMENT, 'staging'),
    ]
    // Stored while nothing was adding detections (a restart, the API down)
    await RadarDetectionService.createDetections(earlier)

    await see(observed(RadarDetectionType.SERVICE, 'billing-service'))

    expect(Object.values(await listed())).toEqual([
      RadarDetectionSource.SYNCED,
      RadarDetectionSource.SYNCED,
      RadarDetectionSource.SYNCED,
    ])
  })

  it('is not added when it is of a kind the catalog does not take', async () => {
    const lock = jest.spyOn(redis, 'lockKey')

    await see({
      ...observed(RadarDetectionType.SERVICE, 'billing-service'),
      type: RadarDetectionType.ENDPOINT,
      id: `${WORKSPACE_ID}:${projectId}:ENDPOINT:billing-service:GET:/invoices`,
    })

    expect(lock).not.toHaveBeenCalled()
    expect(createEntity).not.toHaveBeenCalled()
  })
})

describe('a detection that could not be added', () => {
  it('waits before the next attempt, and leaves the others to be added', async () => {
    const failing = observed(RadarDetectionType.SERVICE, 'broken-service')
    const fine = observed(RadarDetectionType.ENVIRONMENT, 'prod')
    createEntity.mockImplementation(async ({ payload }: any) => {
      if (payload.key === 'broken-service') {
        throw new Error('connect ECONNREFUSED')
      }

      return { entity: { entityId: new ObjectId(), key: payload.key } } as any
    })

    await see(failing, fine)

    expect(await listed()).toEqual({
      'broken-service': RadarDetectionSource.RADAR,
      prod: RadarDetectionSource.SYNCED,
    })
    const postponed = await stored(failing)
    expect(postponed.applyAttempts).toBe(1)
    expect(postponed.applyRetryAt.getTime()).toBeGreaterThan(Date.now() + 30 * 1000)

    // Seen again before then: not tried
    createEntity.mockClear()
    await see(failing)
    expect(createEntity).not.toHaveBeenCalled()
  })

  it('is added once its wait is over', async () => {
    const service = observed(RadarDetectionType.SERVICE, 'billing-service')
    createEntity.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    await see(service)

    await RadarDetectionModel.updateOne({ id: service.id }, { $set: { applyRetryAt: new Date(Date.now() - 1000) } })
    await see(service)

    const added = await stored(service)
    expect(added.isDocumented).toBe(true)
    expect(added.applyRetryAt).toBeUndefined()
    expect(added.applyAttempts).toBeUndefined()
  })

  it('does not show its retry state in the API', async () => {
    const service = observed(RadarDetectionType.SERVICE, 'billing-service')
    createEntity.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    await see(service)

    const [row] = await RadarDetectionService.listRadarDetectionsWithSign(
      { workspaceId: WORKSPACE_ID, projectId }, undefined, undefined, false,
    )

    expect(row).not.toHaveProperty('applyRetryAt')
    expect(row).not.toHaveProperty('applyAttempts')
  })
})

describe('a detection whose entity has another name than the detected one', () => {
  it('waits as well, and is not added over and over', async () => {
    // The API takes the name as the key, the catalog documents it in lower case
    const service = observed(RadarDetectionType.SERVICE, 'Billing_Service')

    await see(service)

    const postponed = await stored(service)
    expect(postponed.isDocumented).toBe(false)
    expect(postponed.applyAttempts).toBe(1)
    expect(postponed.applyRetryAt.getTime()).toBeGreaterThan(Date.now())

    createEntity.mockClear()
    await see(service)
    expect(createEntity).not.toHaveBeenCalled()
  })
})

describe('two replicas', () => {
  it('add a project\'s detections once between them', async () => {
    const detections = ['auth-service', 'billing-service', 'search-service']
      .map(name => observed(RadarDetectionType.SERVICE, name))
    await RadarDetectionService.createDetections(detections)
    createEntity.mockImplementation(async ({ payload }: any) => {
      await new Promise(resolve => setTimeout(resolve, 20))

      return { entity: { entityId: new ObjectId(), key: payload.key } } as any
    })

    const results = await Promise.all([
      DetectionApplyService.applyPendingDetections(WORKSPACE_ID, projectId),
      DetectionApplyService.applyPendingDetections(WORKSPACE_ID, projectId),
    ])

    expect(results.filter(Boolean)).toEqual([{ applied: 3, failed: 0 }])
    expect(createEntity).toHaveBeenCalledTimes(3)
  })

  it('leave the project free for the next pass', async () => {
    await RadarDetectionService.createDetections([observed(RadarDetectionType.SERVICE, 'auth-service')])
    await DetectionApplyService.applyPendingDetections(WORKSPACE_ID, projectId)
    await RadarDetectionService.createDetections([observed(RadarDetectionType.SERVICE, 'billing-service')])

    expect(await DetectionApplyService.applyPendingDetections(WORKSPACE_ID, projectId)).toEqual({ applied: 1, failed: 0 })
  })
})
