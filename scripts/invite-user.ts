import 'dotenv/config'
import mongo from '@multiplayer/mongo'
import { UserModel } from '@multiplayer/models'
import logger from '@multiplayer/logger'

// MONGODB_URI=mongodb://localhost:27017/multiplayer  tsc invite-user.ts -- --emails=user3@gmail.com,user4@gmail.com | bunyan

const main = async () => {
  await mongo.connect()

  const [,userEmails] = process.argv[process.argv.length - 1].split('=')

  const emails = userEmails.split(',')

  const users = await Promise.all(emails.map(email =>
    UserModel.createWithoutProfile(email),
  ))

  logger.info(`Invited users: ${users.map(({ primaryEmail }) => primaryEmail).join(',')}`)

  await mongo.disconnect()
  process.exit(0)
}

main()
