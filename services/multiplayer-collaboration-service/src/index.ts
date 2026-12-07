import '@multiplayer/apm'
import 'dotenv/config.js'
import { default as initWebsocketServer, redisPubClient, redisSubClient } from './socketio'
import http from 'http'
import { app } from './app'
import logger from '@multiplayer/logger'
import { PORT } from './config'
import mongo from '@multiplayer/mongo'
import redis from '@multiplayer/redis'
import { EventConsumer } from './events'
import { YjsEntitiesSocketIO } from './yjs/yjs-entities-socket-io'
import { setYjsEntitiesSocketIO } from './yjs/entity-state.holder'
import { prometheusClient } from './prometheus'
import { kafkaProducer } from './kafka'

function connectKafka() {
  kafkaProducer.connect().catch(() => {
    logger.error('Error happened on Kafka producer connection. Retrying....')
    setTimeout(connectKafka, 3000)
  })
}

function connectMongo() {
  mongo.connect().catch(error => {
    logger.error(error, 'Error happened on initial Mongo connection. Exiting...')
    process.exit(1)
  })
}

async function connectServer() {
  const httpServer = http.createServer(app)
  httpServer.listen(+PORT, () => {
    logger.info(`🚀 Server ready at http://localhost:${PORT}`)
  })

  return initWebsocketServer(httpServer)
    .catch((err) => {
      logger.error(err, 'Error happened on sockets init. Exiting...')
      process.exit(1)
    })
}

let eventConsumer: EventConsumer | undefined

const exitHandler = async (error: Error) => {
  if (error) logger.info('Server exited', error)
  // Its events in hand use Mongo and the redis clients, so before those go
  await eventConsumer?.stop()
  await redis.disconnect()
  if (mongo.connected()) {
    logger.info('Mongo disconnect')
    await mongo.disconnect()
  }
  await kafkaProducer.disconnect()
  await redisPubClient.destroy()
  await redisSubClient.destroy()
  logger.info('Server shut down')
  process.removeListener('exit', exitHandler)
  process.exit()
}

process.on('exit', exitHandler)
process.on('SIGINT', exitHandler)
process.on('SIGTERM', exitHandler)
process.on('uncaughtException', (err) => {
  logger.error('uncaughtException', err)
})

prometheusClient.collectDefaultMetrics({ service: 'collaboration' })
connectKafka()
connectMongo()
connectServer().then(({ yjsIOs, projectIO }) => {
  setYjsEntitiesSocketIO(yjsIOs[0] as YjsEntitiesSocketIO)
  eventConsumer = new EventConsumer(yjsIOs[0] as YjsEntitiesSocketIO, projectIO)
  // The consumer acknowledges its events on the shared client, and waits for it
  redis.connect().catch(err => logger.error(err, 'Error happened on Redis connection'))
  eventConsumer.start()
})
