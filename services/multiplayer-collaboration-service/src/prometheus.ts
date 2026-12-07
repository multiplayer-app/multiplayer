import Prometheus from 'prom-client'
import { DefaultPrometheusClient } from '@multiplayer/prometheus'
import redis from '@multiplayer/redis'
import { REDIS_EVENT_STREAM_GROUP, REDIS_EVENT_STREAM_KEY } from './config'

class PrometheusClient extends DefaultPrometheusClient {
  private readonly retryCounter: Prometheus.Counter
  private readonly activeDocsNumber: Prometheus.Gauge
  private readonly memoryUsedByDoc: Prometheus.Gauge
  private readonly usersInDoc: Prometheus.Gauge
  private readonly eventStreamPending: Prometheus.Gauge
  private readonly eventStreamLag: Prometheus.Gauge

  constructor() {
    super()
    this.retryCounter = new Prometheus.Counter({
      name: 'retry_internal_requests_total',
      help: 'Count of retried requests sent to connected services',
      labelNames: ['baseUrl'],
    })
    this.register.registerMetric(this.retryCounter)

    this.activeDocsNumber = new Prometheus.Gauge({
      name: 'yjs_active_docs_total',
      help: 'Number of yjs docs in memory',
    })
    this.register.registerMetric(this.activeDocsNumber)

    this.memoryUsedByDoc = new Prometheus.Gauge({
      name: 'yjs_active_doc_state_bytes',
      help: 'Size of active document state',
      labelNames: ['projectBranch', 'entityId'],
    })
    this.register.registerMetric(this.memoryUsedByDoc)

    this.usersInDoc = new Prometheus.Gauge({
      name: 'yjs_doc_users_total',
      help: 'Active users in doc',
      labelNames: ['projectBranch', 'entityId'],
    })
    this.register.registerMetric(this.usersInDoc)

    this.eventStreamLag = new Prometheus.Gauge({
      name: 'event_stream_lag',
      help: 'Events this service has not taken from the event stream yet (Redis 7.0 and later)',
    })
    this.register.registerMetric(this.eventStreamLag)

    this.eventStreamPending = new Prometheus.Gauge({
      name: 'event_stream_pending',
      help: 'Events this service has taken from the event stream and not finished',
      // Read on every scrape, for both gauges
      collect: async () => {
        const stats = await redis.getStreamGroupStats(REDIS_EVENT_STREAM_KEY, REDIS_EVENT_STREAM_GROUP)
          .catch(() => undefined)

        if (!stats) {
          return
        }

        this.eventStreamPending.set(stats.pending)

        if (stats.lag !== undefined) {
          this.eventStreamLag.set(stats.lag)
        }
      },
    })
    this.register.registerMetric(this.eventStreamPending)
  }

  updateRetryCounter(baseUrl: string) {
    this.retryCounter.labels({ baseUrl }).inc()
  }

  incUsersInDocNumber(projectBranch: string, entityId: string) {
    this.usersInDoc.labels({ projectBranch, entityId }).inc(1)
  }

  decUsersInDocNumber(projectBranch: string, entityId: string) {
    this.usersInDoc.labels({ projectBranch, entityId }).dec(1)
  }
}

export const prometheusClient = new PrometheusClient()

