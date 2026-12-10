import path from 'path'
import express, {
  type Request,
  type Response,
  type NextFunction,
} from 'express'
import bodyParser from 'body-parser'
import cookieParser from 'cookie-parser'
import { CronJob } from 'cron'
import logger, { loggerExpressMiddleware } from '@multiplayer/logger'
import {
  sessionMiddleware,
  Config as AuthConfig,
} from '@multiplayer/auth'
import mongo from '@multiplayer/mongo'
import redis from '@multiplayer/redis'
import { Store } from './store'
import {
  expressErrorHandlerMiddleware,
  corsMiddleware,
} from '@multiplayer/util'
import api from './api'
import * as swagger from './swagger'
import {
  OtelLogsWorker,
  OtelTracesWorker,
  DebugSessionWorker,
  SessionNotesWorker,
  SocketWorker,
  AgentWorker,
  ChatWorker,
} from './worker'
import {
  API_PREFIX,
  ANALYTICS_DB_ENGINE,
  KAFKA_OTEL_D0C_TRACES_TOPIC,
  KAFKA_OTEL_DEB_LOGS_TOPIC,
  KAFKA_OTEL_DEB_TRACES_TOPIC,
  KAFKA_OTEL_CDB_LOGS_TOPIC,
  KAFKA_OTEL_CDB_TRACES_TOPIC,
  KAFKA_OTEL_ERROR_SPAN_TOPIC,
  CORS_DOMAIN,
  KAFKA_CONSUME_CONCURRENT_PARTITIONS,
  KAFKA_SESSION_NOTES_UPDATE_TOPIC,
  KAFKA_START_TIMEOUT_MS,
} from './config'
import {
  kafkaConsumer,
  kafkaStoreConsumer,
  kafkaProducer,
} from './libs'
import { retryWithBackoff } from './libs/retry'
import * as StoreLeaderElection from './store/leader-election'
import { LeaderGatedConsumer } from './store/leader-gated-consumer'
import * as StoreLeaderListener from './store/leader-listener'
import debugSessionsAgent from './routes/debug-sessions-agent'
import continuousDebugSessionsAgent from './routes/continuous-debug-sessions-agent'
import remoteSessionsRecordingAgent from './routes/conditional-recording-agent'
import metricsAgent from './routes/metrics-agent'

// The 5 Store-backed topics (debug/continuous-debug-session spans+logs, error spans)
// run on their own consumer/groupId so they can be gated by leadership when
// ANALYTICS_DB_ENGINE=duckdb (a single embedded local file per pod can only be safely
// written by one replica - see src/store/leader-election.ts). In clickhouse mode
// (a real shared server, no such constraint) this consumer just starts once at boot
// like any other, unconditionally, on every replica.
let storeConsumerTopicsSubscribed = false

const startStoreConsumer = async () => {
  if (!storeConsumerTopicsSubscribed) {
    await kafkaStoreConsumer.subscribe(
      KAFKA_OTEL_DEB_LOGS_TOPIC,
      OtelLogsWorker.handleDebOtelLogFromKafka,
    )
    await kafkaStoreConsumer.subscribe(
      KAFKA_OTEL_DEB_TRACES_TOPIC,
      OtelTracesWorker.handleDebOtelTraceFromKafka,
    )
    await kafkaStoreConsumer.subscribe(
      KAFKA_OTEL_CDB_LOGS_TOPIC,
      OtelLogsWorker.handleCdbOtelLogFromKafka,
    )
    await kafkaStoreConsumer.subscribe(
      KAFKA_OTEL_CDB_TRACES_TOPIC,
      OtelTracesWorker.handleCdbOtelTraceFromKafka,
    )
    await kafkaStoreConsumer.subscribe(
      KAFKA_OTEL_ERROR_SPAN_TOPIC,
      OtelTracesWorker.handleErrorTraceFromKafka,
    )
    storeConsumerTopicsSubscribed = true
  }

  await kafkaStoreConsumer.connect()
  await kafkaStoreConsumer.listen({
    partitionsConsumedConcurrently: KAFKA_CONSUME_CONCURRENT_PARTITIONS,
    // This is a brand-new consumer group (split out from the main `radar` group) -
    // fromBeginning only matters the very first time a group is ever seen, and
    // replaying all retained history into the analytics store would flood duplicates
    // (these tables are append-only with no dedup). Once committed offsets exist,
    // reconnecting (e.g. regaining leadership) always resumes from them regardless
    // of this flag.
    fromBeginning: false,
  })
}

const stopStoreConsumer = async () => {
  await kafkaStoreConsumer.disconnect()
}

// Kafka start-up policy:
// - The main consumer, the producer and (clickhouse mode) the store consumer are
//   retried for KAFKA_START_TIMEOUT_MS, then reported to the handler startKafka()
//   installs; index.ts exits so the replica gets restarted. A replica that stays up
//   without them would look healthy while consuming nothing.
// - The leader-only store consumer (duckdb mode) is retried for as long as this
//   replica stays leader and never takes the process down (see LeaderGatedConsumer).
// When kafkajs stops a running consumer for good (onCrash: an error it classes as not
// retriable, e.g. an authorization failure), retrying can't help: a boot-time consumer
// is reported at once, the leader-only one is restarted after a pause.
let kafkaStopping = false
const LEADER_STORE_CONSUMER_RESTART_DELAY_MS = 30_000

// Only logs until startKafka() installs the real handler: tests import the app.
let onKafkaStartFailure = (err: unknown, msg: string) => {
  logger.error(err, msg)
}

// Start attempts under way. Shutdown waits for them before it disconnects: an attempt
// that ends after the disconnect would connect again and rejoin its group.
const startsInFlight = new Set<Promise<void>>()

const tracked = (start: () => Promise<void>) => (): Promise<void> => {
  const attempt = start()
  startsInFlight.add(attempt)
  attempt.then(
    () => startsInFlight.delete(attempt),
    () => startsInFlight.delete(attempt),
  )
  return attempt
}

const superviseStart = async (name: string, start: () => Promise<void>): Promise<boolean> => {
  try {
    return await retryWithBackoff(tracked(start), {
      name,
      isCurrent: () => !kafkaStopping,
      deadlineMs: KAFKA_START_TIMEOUT_MS,
    })
  } catch (err) {
    if (!kafkaStopping) {
      onKafkaStartFailure(err, `${name} failed to start within ${KAFKA_START_TIMEOUT_MS / 1000}s`)
    }
    return false
  }
}

// Set by startKafka(): only the running service retries. A test that imports the app can
// still gain leadership (duckdb mode with a reachable Redis): it gets a single, logged
// attempt, so no retry loop outlives the test.
let kafkaSupervised = false

const leaderStoreConsumer = new LeaderGatedConsumer({
  name: '[STORE-LEADER] Store kafka consumer',
  start: startStoreConsumer,
  stop: stopStoreConsumer,
  isLeader: StoreLeaderElection.isLeader,
  shouldRetry: () => kafkaSupervised,
  restartDelayMs: LEADER_STORE_CONSUMER_RESTART_DELAY_MS,
})

const onGainLeadership = () => {
  leaderStoreConsumer.onGain()
  void StoreLeaderListener.start().catch(err => logger.error(err, '[STORE-LEADER] Failed to start store RPC listener'))
}

const onLossLeadership = () => {
  leaderStoreConsumer.onLoss()
  void StoreLeaderListener.stop().catch(err => logger.error(err, '[STORE-LEADER] Failed to stop store RPC listener'))
}

kafkaStoreConsumer.onCrash((err) => {
  if (kafkaStopping) {
    return
  }
  if (ANALYTICS_DB_ENGINE !== 'duckdb') {
    onKafkaStartFailure(err, '[STORE] Store kafka consumer stopped by an error kafkajs does not retry')
  } else {
    leaderStoreConsumer.onCrash(err)
  }
})

mongo.connect()
redis.connect().then(() => {
  // No-op unless ANALYTICS_DB_ENGINE=duckdb (see leader-election.ts) - in clickhouse
  // mode these hooks simply never fire.
  StoreLeaderElection.start({ onGain: onGainLeadership, onLoss: onLossLeadership })
})
Store.connect().catch(err => logger.error(err, '[STORE] Failed to connect'))

// Registered once: starting is retried, and the lib keeps every listener it's given.
let mainConsumerTopicsSubscribed = false

const startMainConsumer = async () => {
  if (!mainConsumerTopicsSubscribed) {
    await kafkaConsumer.subscribe(
      KAFKA_OTEL_D0C_TRACES_TOPIC,
      OtelTracesWorker.handleD0cOtelTraceFromKafka,
    )
    await kafkaConsumer.subscribe(
      KAFKA_SESSION_NOTES_UPDATE_TOPIC,
      SessionNotesWorker.processMessage,
    )
    mainConsumerTopicsSubscribed = true
  }

  await kafkaConsumer.connect()
  await kafkaConsumer.listen({
    partitionsConsumedConcurrently: KAFKA_CONSUME_CONCURRENT_PARTITIONS,
  })
}

kafkaConsumer.onCrash((err) => {
  if (!kafkaStopping) {
    onKafkaStartFailure(err, '[KAFKA] Kafka consumer stopped by an error kafkajs does not retry')
  }
})

/**
 * Starts the Kafka consumers and the producer. Called by index.ts, not on import, so a
 * test that imports the app doesn't join the consumer groups. onFailure is called when
 * one of them still can't start after KAFKA_START_TIMEOUT_MS.
 */
export const startKafka = (onFailure: (err: unknown, msg: string) => void) => {
  onKafkaStartFailure = onFailure
  kafkaSupervised = true

  // Consumer and producer are retried separately: a retry must never restart a
  // consumer that is already running (kafkajs refuses to subscribe one).
  void Promise.all([
    superviseStart('[KAFKA] Kafka consumer', startMainConsumer),
    superviseStart('[KAFKA] Kafka producer', () => kafkaProducer.connect()),
  ]).then(async ([consumerStarted, producerStarted]) => {
    if (consumerStarted && producerStarted) {
      // Catch-up for updates left unprocessed: logged on failure, since both are up.
      await SessionNotesWorker.processLeftUpdates(kafkaProducer, KAFKA_SESSION_NOTES_UPDATE_TOPIC)
        .catch(err => logger.error(err, '[SESSION-NOTES] Failed to re-queue left updates'))
    }
  })

  if (ANALYTICS_DB_ENGINE !== 'duckdb') {
    // Election is inert in clickhouse mode, so nothing will ever call startStoreConsumer
    // via onGain - start it the same way every other consumer here starts: once, at
    // boot, unconditionally, on every replica (matches pre-split behavior exactly).
    void superviseStart('[STORE] Store kafka consumer', startStoreConsumer)
  }
}

/**
 * Stops all Kafka start retries and restarts at once, so none of them reconnects or
 * reports a failure while the service shuts down, and resolves when the start attempts
 * already under way have ended (each is bounded by kafkajs' own retries). index.ts
 * awaits it before disconnecting anything from Kafka.
 */
export const stopKafkaSupervision = async () => {
  kafkaStopping = true
  leaderStoreConsumer.shutdown()
  await Promise.allSettled([...startsInFlight, leaderStoreConsumer.settled()])
}

export const app = express()

app.disable('x-powered-by')
app.set('query parser', 'extended')
app.use(bodyParser.json({
  limit: '200mb',
}))
app.use(loggerExpressMiddleware())

app.use(cookieParser())
sessionMiddleware(app)

app.use(`${API_PREFIX}/debug-sessions`, debugSessionsAgent)
app.use(`${API_PREFIX}/continuous-debug-sessions`, continuousDebugSessionsAgent)
app.use(`${API_PREFIX}/remote-session-recording`, remoteSessionsRecordingAgent)
app.use(`${API_PREFIX}/metrics`, metricsAgent)

app.use(corsMiddleware({
  corsDomain: CORS_DOMAIN,
  allowedHeaders: [
    AuthConfig.AUTH_HEADER_NAME,
    AuthConfig.CURRENT_USER_HEADER_NAME,
    AuthConfig.OAUTH_HEADER_NAME,
    'x-socket-id',
  ],
}))

swagger.init(app)

app.use(API_PREFIX, api)

app.use(`${API_PREFIX}/static`,
  express.static(path.join(__dirname, '../static/build')),
)

// eslint-disable-next-line
// @ts-ignore
app.use((req: Request, res: Response, next: NextFunction) => {
  res.status(404).send('Not found')
})

app.use(expressErrorHandlerMiddleware)

DebugSessionWorker.startFinalizingDebugSessions()

new CronJob(
  '*/5 * * * *',
  SocketWorker.clearStuckSocketConnections,
  null,
  true,
)

new CronJob(
  '*/2 * * * *',
  AgentWorker.clearStuckSocketsForAgents,
  null,
  true,
)

// Stuck-chat sweep: boot pass (recover state orphaned by the previous deploy)
// plus a cron so persisted respondBy deadlines are enforced even when the
// in-memory timers died with a previous instance.
new CronJob(
  '*/2 * * * *',
  ChatWorker.clearStuckProcessingChats,
  null,
  true,
)

void ChatWorker.clearStuckProcessingChats()
