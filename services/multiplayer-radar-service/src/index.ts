import '@multiplayer/apm'
import 'dotenv/config'
import http from 'http'
import logger from '@multiplayer/logger'
import { app, startKafka, stopKafkaSupervision } from './app'
import * as EventConsumer from './events'
import { PORT } from './config'
import * as websocket from './websocket'
import { kafkaConsumer, kafkaStoreConsumer, kafkaProducer } from './libs'
import { Store } from './store'
import * as StoreLeaderElection from './store/leader-election'
import * as StoreLeaderListener from './store/leader-listener'
import { checkpointActiveDebugSessionsToS3, stopFinalizingDebugSessions } from './worker/debug-session.worker'

const httpServer = http.createServer(app)

const onReady = () => {
  logger.info(`🚀 Server ready at http://localhost:${PORT}`)
}

websocket.start(httpServer)

httpServer.listen(PORT, onReady)

// Started here and not with the app: a test that imports the app must not take the events
// other suites have published
EventConsumer.start()

const events = [
  'exit',
  'SIGINT',
  'SIGTERM',
]

// Shutdown runs once: a signal during shutdown, or the 'exit' event it ends with,
// returns the shutdown already under way instead of starting a second one beside it.
// So a teardown that fails must still end the process: it exits with 1.
let shutdown: Promise<void> | undefined

const exitHandler = (error: any): Promise<void> => {
  if (!shutdown) {
    shutdown = teardown(error)
  }
  return shutdown
}

const teardown = async (error: any) => {
  let failed = !!error
  try {
    await stopServices(error)
  } catch (err) {
    failed = true
    logger.error(err, 'Shutdown failed')
  } finally {
    events.forEach(event => process.removeListener(event, exitHandler))
    process.exit(Number(failed))
  }
}

const stopServices = async (error: any) => {
  if (error) {
    logger.error(error, 'Server exited with error')
  }
  // Called first, and awaited before anything is disconnected from Kafka: no start or
  // restart retry may reconnect, or report the disconnect as a failure to start.
  const kafkaStartsEnded = stopKafkaSupervision()
  // Stop taking on new store work before tearing down the store connection itself:
  // release the RPC listener and the store-topic consumer (no-ops if this replica
  // wasn't leader), checkpoint any not-yet-transferred session data to S3 while still
  // holding leadership and the store connection is alive, then release the election
  // lease so a rolling deploy fails over immediately instead of waiting out the lease
  // TTL (see leader-election.ts).
  // The event consumer finishes its events in hand beside all that, and before the store
  // they may read goes.
  const eventConsumerStopped = EventConsumer.stop()
    .catch(err => logger.error(err, 'Failed to stop the event consumer'))
  await StoreLeaderListener.stop()
  await kafkaStartsEnded
  await kafkaStoreConsumer.disconnect()
  await stopFinalizingDebugSessions()
  await checkpointActiveDebugSessionsToS3()
  await eventConsumerStopped
  await StoreLeaderElection.stop()
  await Store.disconnect()
  await kafkaConsumer.disconnect()
  await kafkaProducer.disconnect()
}

events.forEach(event => process.on(event, exitHandler))

process.on('uncaughtException', (error: any) => {
  logger.error(error, 'uncaughtException')
})

// A replica whose Kafka consumer or producer still can't start after
// KAFKA_START_TIMEOUT_MS of retries (e.g. a topic that doesn't exist where topic
// auto-creation is off), or whose consumer kafkajs stopped for good, would otherwise
// stay up without consuming anything. Exit instead, so it gets restarted and the
// failure is visible. Nobody waits on this exit, so a teardown that hangs is cut short
// after EXIT_DEADLINE_MS. A signal's shutdown isn't: the orchestrator that sent it
// decides how long the S3 checkpoint may take.
const EXIT_DEADLINE_MS = 120_000

const exitOnKafkaFailure = (error: unknown, msg: string) => {
  if (shutdown) {
    return
  }
  logger.fatal(error, `${msg}, exiting`)
  setTimeout(() => process.exit(1), EXIT_DEADLINE_MS)
  void exitHandler(error || new Error(msg))
}

startKafka(exitOnKafkaFailure)
