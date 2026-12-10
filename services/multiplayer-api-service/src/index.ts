import '@multiplayer/apm'
import 'dotenv/config'
import http from 'http'
import logger from '@multiplayer/logger'
import { app } from './app'
import { PORT } from './config'
import mongo from '@multiplayer/mongo'
import { redisClient } from './redis'
import { Opensearch } from './lib'
import { kafkaConsumer, kafkaProducer } from './kafka'

const httpServer = http.createServer(app)
const onReady = () => {
  logger.info(`🚀 Server ready at http://localhost:${PORT}`)
}

// Producer first: the consumer's start re-queues pending updates through it. One after
// the other, so a retry never restarts a consumer that is already running (kafkajs
// refuses to subscribe a running consumer).
const connectKafka = () => {
  kafkaProducer.connect()
    .then(() => kafkaConsumer.connect())
    .catch((err) => {
      logger.error(err, 'Failed to start Kafka, retrying in 3s')
      setTimeout(connectKafka, 3000)
    })
}

// kafkajs gave up on the running consumer (an error it doesn't retry): start it again
// the same way, after a pause, instead of leaving the service up without consuming.
kafkaConsumer.onCrash((err) => {
  logger.error(err, 'Kafka consumer stopped by an error kafkajs does not retry, restarting it in 3s')
  setTimeout(connectKafka, 3000)
})

redisClient.connect()
  .then(connectKafka)
  .catch((err) => logger.error(err))
Opensearch.init().catch((err) => logger.error(err))

httpServer.listen(PORT, onReady)

const exitHandler = async (error: Error) => {
  if (error) logger.info('Server exited with error', error)
  await mongo.disconnect()
  await redisClient.destroy()
  await kafkaConsumer.disconnect()
  await kafkaProducer.disconnect()
  process.removeListener('exit', exitHandler)
  process.exit()
}

process.on('exit', exitHandler)
process.on('SIGINT', exitHandler)
process.on('SIGTERM', exitHandler)
process.on('uncaughtException', (err) => {
  logger.error('uncaughtException', err)
})
