import Mongo from '@multiplayer/mongo'
import { AccessControlRoleUtil } from '@multiplayer/auth'
import * as Mock from './mock'

const wait = ms => new Promise(res => setTimeout(res, ms))

global.beforeAll(async () => {
  await Mongo.connect()
  await Mock.roles()
  // Roles are also loaded on Mongo "connected", which races Mock.roles() on a fresh DB;
  // reload so suites relying on in-memory roles don't depend on suite order.
  await AccessControlRoleUtil.loadRoles()

  await wait(1400)
})

global.afterAll(async () => {
  await Mongo.disconnect()
})
