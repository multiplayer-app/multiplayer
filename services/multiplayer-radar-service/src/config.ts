export const PORT = process.env.PORT || '3000'
export const CORS_DOMAIN = process.env.CORS_DOMAIN || '*'
export const API_PREFIX = process.env.API_PREFIX || '/v0/radar'
export const SWAGGER_ENABLED = (process.env.SWAGGER_ENABLED || 'false') === 'true'

// Redis stream the API service publishes entity/branch events to, and the consumer group this
// service reads it as
export const REDIS_EVENT_STREAM_KEY = process.env.REDIS_EVENT_STREAM_KEY || 'multiplayer:events'
export const REDIS_EVENT_STREAM_GROUP = process.env.REDIS_EVENT_STREAM_GROUP || 'radar'
// Redis list followers push Store calls to and the leader pops them from (see
// src/store/remote/rpc.ts) - only used when ANALYTICS_DB_ENGINE=duckdb.
export const REDIS_STORE_RPC_KEY = process.env.REDIS_STORE_RPC_KEY || 'radar:duckdb:store-rpc'

// Analytics store backend for detections/params/flows/otel traces & logs/rrweb events.
// 'clickhouse' (default) keeps the existing behavior unchanged. 'duckdb' is a
// lightweight, fully self-hosted alternative (see services/multiplayer-radar-service/src/store).
export const ANALYTICS_DB_ENGINE = process.env.ANALYTICS_DB_ENGINE || 'clickhouse'

// Only used when ANALYTICS_DB_ENGINE=duckdb. Must be on a persistent volume in any real
// deployment - a container restart wipes this path otherwise. Multi-replica deployments
// are coordinated via Redis leader election (see src/store/leader-election.ts): one
// leader owns all DuckDB I/O, followers forward over REDIS_STORE_RPC_KEY.
export const DUCKDB_FILE_PATH = process.env.DUCKDB_FILE_PATH || './data/radar.duckdb'

// Store leader election (only active when ANALYTICS_DB_ENGINE=duckdb). Routing to the
// leader goes entirely through REDIS_STORE_RPC_KEY by name - the lease value only
// identifies who holds it, not where to reach them, so no replica address is needed.
export const REDIS_STORE_LEADER_KEY = process.env.REDIS_STORE_LEADER_KEY || 'radar:duckdb:leader'
export const STORE_LEADER_TTL_SECONDS = process.env.STORE_LEADER_TTL_SECONDS
  ? Number(process.env.STORE_LEADER_TTL_SECONDS)
  : 15
export const STORE_LEADER_RENEW_INTERVAL_MS = process.env.STORE_LEADER_RENEW_INTERVAL_MS
  ? Number(process.env.STORE_LEADER_RENEW_INTERVAL_MS)
  : 5000
// Must comfortably exceed the worst-case failover detection window (TTL + one renew
// tick, ~20s with the defaults above) so an in-flight forward has a real chance to
// succeed once a new leader takes over, rather than timing out first.
export const STORE_FORWARD_TIMEOUT_MS = process.env.STORE_FORWARD_TIMEOUT_MS
  ? Number(process.env.STORE_FORWARD_TIMEOUT_MS)
  : 30_000
export const STORE_FORWARD_S3_MOVE_TIMEOUT_MS = process.env.STORE_FORWARD_S3_MOVE_TIMEOUT_MS
  ? Number(process.env.STORE_FORWARD_S3_MOVE_TIMEOUT_MS)
  : 300_000

// Only used when ANALYTICS_DB_ENGINE=duckdb. On graceful shutdown, the leader
// checkpoints every not-yet-transferred session's data to S3 (see
// checkpointActiveDebugSessionsToS3 in debug-session.worker.ts) before the process
// exits, since DuckDB's local file is otherwise the only copy of in-progress session
// data. Bounded so shutdown can't hang indefinitely on a large backlog - keep
// comfortably under whatever terminationGracePeriodSeconds the deployment uses.
export const SHUTDOWN_S3_CHECKPOINT_TIMEOUT_MS = process.env.SHUTDOWN_S3_CHECKPOINT_TIMEOUT_MS
  ? Number(process.env.SHUTDOWN_S3_CHECKPOINT_TIMEOUT_MS)
  : 25_000
export const SHUTDOWN_S3_CHECKPOINT_CONCURRENCY = process.env.SHUTDOWN_S3_CHECKPOINT_CONCURRENCY
  ? Number(process.env.SHUTDOWN_S3_CHECKPOINT_CONCURRENCY)
  : 3

export const CLICKHOUSE_DEBUG_SESSION_DB = process.env.CLICKHOUSE_DEBUG_SESSION_DB || 'debug_session'
export const CLICKHOUSE_DEBUG_SESSION_RRWEB_TABLE_NAME = process.env.CLICKHOUSE_DEBUG_SESSION_RRWEB_TABLE_NAME || 'rrweb_events'
export const CLICKHOUSE_DEBUG_SESSION_TRACES_TABLE_NAME = process.env.CLICKHOUSE_DEBUG_SESSION_TRACES_TABLE_NAME || 'otel_traces'
export const CLICKHOUSE_DEBUG_SESSION_LOGS_TABLE_NAME = process.env.CLICKHOUSE_DEBUG_SESSION_LOGS_TABLE_NAME || 'otel_logs'

// One replica at a time adds a project's detected components and environments to its catalog
export const REDIS_RADAR_DETECTION_APPLY_LOCK_PREFIX = process.env.REDIS_RADAR_DETECTION_APPLY_LOCK_PREFIX || 'detection_apply_lock:'
export const RADAR_DETECTION_APPLY_LOCK_SECONDS = process.env.RADAR_DETECTION_APPLY_LOCK_SECONDS
  ? Number(process.env.RADAR_DETECTION_APPLY_LOCK_SECONDS)
  : 120

export const REDIS_RELEASE_PREFIX = process.env.REDIS_RELEASE_PREFIX || 'release:'
export const REDIS_RELEASE_TTL = process.env.REDIS_RELEASE_TTL
  ? Number(process.env.REDIS_RELEASE_TTL)
  : 10

export const REDIS_CLIENT_ID_SOCKET_PREFIX = process.env.REDIS_CLIENT_ID_SOCKET_PREFIX || 'client_id_socket:'
export const REDIS_CLIENT_ID_SOCKET_TTL = process.env.REDIS_CLIENT_ID_SOCKET_TTL
  ? Number(process.env.REDIS_CLIENT_ID_SOCKET_TTL)
  : 3 * 1440 // 3 days

export const REDIS_CLIENT_ID_DEBUG_SESSION_PREFIX = process.env.REDIS_CLIENT_ID_DEBUG_SESSION_PREFIX || 'client_id_debug_session:'
export const REDIS_CLIENT_ID_DEBUG_SESSION_TTL = process.env.REDIS_CLIENT_ID_DEBUG_SESSION_TTL
  ? Number(process.env.REDIS_CLIENT_ID_DEBUG_SESSION_TTL)
  : 60

export const REDIS_DEPLOYMENT_PREFIX = process.env.REDIS_DEPLOYMENT_PREFIX || 'deployment:'
export const REDIS_DEPLOYMENT_TTL = process.env.REDIS_DEPLOYMENT_TTL
  ? Number(process.env.REDIS_DEPLOYMENT_TTL)
  : 10

export const REDIS_ISSUE_RESOLVE_LOCK_PREFIX = process.env.REDIS_ISSUE_RESOLVE_LOCK_PREFIX || 'issue_resolve_lock:'
export const REDIS_ISSUE_RESOLVE_LOCK_TTL = process.env.REDIS_ISSUE_RESOLVE_LOCK_TTL
  ? Number(process.env.REDIS_ISSUE_RESOLVE_LOCK_TTL)
  : 10


export const REDIS_SOCKET_LOCK_KEY_PREFIX = process.env.REDIS_SOCKET_LOCK_KEY_PREFIX || 'socket_check_lock'

export const REDIS_DEBUG_SESSION_SHORT_ID_CACHE_PREFIX = process.env.REDIS_DEBUG_SESSION_SHORT_ID_CACHE_PREFIX || 'debug_session_short_id:'
export const REDIS_DEBUG_SESSION_CACHE_PREFIX = process.env.REDIS_DEBUG_SESSION_CACHE_PREFIX || 'debug_session:'
export const REDIS_DEBUG_SESSION_TTL = process.env.REDIS_DEBUG_SESSION_TTL
  ? Number(process.env.REDIS_DEBUG_SESSION_TTL)
  : 30
export const DEBUG_SESSION_MAX_DURATION_SECONDS = process.env.DEBUG_SESSION_MAX_DURATION_SECONDS
  ? Number(process.env.DEBUG_SESSION_MAX_DURATION_SECONDS)
  : 10 * 60 + 30
// How long a stopped session waits for late spans and logs before its data is moved to S3
export const DEBUG_SESSION_FINALIZE_GRACE_SECONDS = process.env.DEBUG_SESSION_FINALIZE_GRACE_SECONDS
  ? Number(process.env.DEBUG_SESSION_FINALIZE_GRACE_SECONDS)
  : 40
// How often the replica in charge looks for sessions due to be finalized
export const DEBUG_SESSION_FINALIZE_INTERVAL_SECONDS = process.env.DEBUG_SESSION_FINALIZE_INTERVAL_SECONDS
  ? Number(process.env.DEBUG_SESSION_FINALIZE_INTERVAL_SECONDS)
  : 10
// A taken session is not taken again within this time: it has to outlast the slowest move to S3
export const DEBUG_SESSION_FINALIZE_LEASE_SECONDS = process.env.DEBUG_SESSION_FINALIZE_LEASE_SECONDS
  ? Number(process.env.DEBUG_SESSION_FINALIZE_LEASE_SECONDS)
  : 5 * 60
export const DEBUG_SESSION_FINALIZE_MAX_ATTEMPTS = process.env.DEBUG_SESSION_FINALIZE_MAX_ATTEMPTS
  ? Number(process.env.DEBUG_SESSION_FINALIZE_MAX_ATTEMPTS)
  : 24
export const DEBUG_SESSION_FINALIZE_CONCURRENCY = process.env.DEBUG_SESSION_FINALIZE_CONCURRENCY
  ? Number(process.env.DEBUG_SESSION_FINALIZE_CONCURRENCY)
  : 3
// How long a shutdown waits for the sessions being finalized before it goes on
export const DEBUG_SESSION_FINALIZE_STOP_TIMEOUT_MS = process.env.DEBUG_SESSION_FINALIZE_STOP_TIMEOUT_MS
  ? Number(process.env.DEBUG_SESSION_FINALIZE_STOP_TIMEOUT_MS)
  : 5_000
export const REDIS_DEBUG_SESSION_FINALIZE_TICK_LOCK = process.env.REDIS_DEBUG_SESSION_FINALIZE_TICK_LOCK || 'debug_session_finalize_tick'

export const REDIS_CONTINUOUS_DEBUG_SESSION_PREFIX = process.env.REDIS_CONTINUOUS_DEBUG_SESSION_PREFIX || 'continuous_debug_session:'
// export const REDIS_CONTINUOUS_DEBUG_SESSION_TTL = process.env.REDIS_CONTINUOUS_DEBUG_SESSION_TTL
//   ? Number(process.env.REDIS_CONTINUOUS_DEBUG_SESSION_TTL)
//   : 10 * 60

export const REDIS_ENTITY_CACHE_PREFIX = process.env.REDIS_ENTITY_CACHE_PREFIX || 'entity:'
export const REDIS_ENTITY_TTL = process.env.REDIS_ENTITY_TTL
  ? Number(process.env.REDIS_ENTITY_TTL)
  : 30

export const REDIS_CONDITIONAL_SESSION_RECORDINGS_FILTERS_PREFIX = process.env.REDIS_CONDITIONAL_SESSION_RECORDINGS_FILTERS_PREFIX || 'conditional_session_recordings_filters:'
export const REDIS_CONDITIONAL_SESSION_RECORDINGS_FILTERS_TTL = process.env.REDIS_CONDITIONAL_SESSION_RECORDINGS_FILTERS_TTL
  ? Number(process.env.REDIS_CONDITIONAL_SESSION_RECORDINGS_FILTERS_TTL)
  : 30

export const REDIS_PROJECT_PREFIX = process.env.REDIS_PROJECT_PREFIX || 'project:'
export const REDIS_PROJECT_TTL = process.env.REDIS_PROJECT_TTL
  ? Number(process.env.REDIS_PROJECT_TTL)
  : 30

export const REDIS_SESSION_RECORDING_ISSUE_THROTTLE_CACHE_PREFIX = process.env.REDIS_SESSION_RECORDING_ISSUE_THROTTLE_CACHE_PREFIX || 'session_recording_issue_throttle:'
export const REDIS_SESSION_RECORDING_ISSUE_THROTTLE_CACHE_TTL = process.env.REDIS_SESSION_RECORDING_ISSUE_THROTTLE_CACHE_TTL
  ? Number(process.env.REDIS_SESSION_RECORDING_ISSUE_THROTTLE_CACHE_TTL)
  : 12 * 60 * 60 // 12 hours

export const REDIS_CLIENT_ID_END_USER_PREFIX = process.env.REDIS_CLIENT_ID_END_USER_PREFIX || 'client_id_end_user:'
export const REDIS_CLIENT_ID_END_USER_TTL = process.env.REDIS_CLIENT_ID_END_USER_TTL
  ? Number(process.env.REDIS_CLIENT_ID_END_USER_TTL)
  : 1 * 60 // 1 minute

export const API_SERVICE_URI = process.env.API_SERVICE_URI || 'http://localhost:3001/v0/api'
export const INTERNAL_API_SERVICE_URI = process.env.INTERNAL_API_SERVICE_URI || 'http://localhost:3001/internal/v0/api'
export const INTERNAL_COLLABORATION_SERVICE_URI = process.env.INTERNAL_COLLABORATION_SERVICE_URI || 'http://localhost:3002/internal/v0/collaboration'
// A request to another service of ours fails after this long. Without it one that is never
// answered holds its caller for good.
export const INTERNAL_REQUEST_TIMEOUT_MS = process.env.INTERNAL_REQUEST_TIMEOUT_MS
  ? Number(process.env.INTERNAL_REQUEST_TIMEOUT_MS)
  : 60 * 1000

export const INTEGRATION_JWT_SECRET = process.env.INTEGRATION_JWT_SECRET || 'sample_jwt_secret'

export const KAFKA_URI = (process.env.KAFKA_URI as string || '').split(',')
export const KAFKA_CONSUME_CONCURRENT_PARTITIONS = process.env.KAFKA_CONSUME_CONCURRENT_PARTITIONS
  ? Number(process.env.KAFKA_CONSUME_CONCURRENT_PARTITIONS)
  : 3
// How long the consumers and producer keep retrying to start (at boot, or after kafkajs
// gave up on a consumer) before the service exits. Covers a broker that is still
// starting and topics that are created shortly after boot.
export const KAFKA_START_TIMEOUT_MS = Number.parseInt(process.env.KAFKA_START_TIMEOUT_MS || '180000')
export const KAFKA_OTEL_D0C_TRACES_TOPIC = process.env.KAFKA_OTEL_D0C_TRACES_TOPIC || 'otlp_spans_d0c'
export const KAFKA_OTEL_DEB_TRACES_TOPIC = process.env.KAFKA_OTEL_DEB_TRACES_TOPIC || 'otlp_spans_deb'
export const KAFKA_OTEL_DEB_LOGS_TOPIC = process.env.KAFKA_OTEL_DEB_LOGS_TOPIC || 'otlp_logs_deb'
export const KAFKA_OTEL_CDB_TRACES_TOPIC = process.env.KAFKA_OTEL_CDB_TRACES_TOPIC || 'otlp_spans_cdb'
export const KAFKA_OTEL_CDB_LOGS_TOPIC = process.env.KAFKA_OTEL_CDB_LOGS_TOPIC || 'otlp_logs_cdb'
export const KAFKA_OTEL_ERROR_SPAN_TOPIC = process.env.KAFKA_OTEL_ERROR_SPAN_TOPIC || 'otlp_spans_error'

export const KAFKA_SESSION_NOTES_UPDATE_TOPIC = process.env.KAFKA_SESSION_NOTES_UPDATE_TOPIC || 'session_notes_updates'

export const REDIS_OTEL_SPAN_CACHE_PREFIX = process.env.REDIS_OTEL_SPAN_CACHE_PREFIX || 'otel_span:'
export const REDIS_OTEL_SPAN_CACHE_TTL = process.env.REDIS_OTEL_SPAN_CACHE_TTL
  ? Number(process.env.REDIS_OTEL_SPAN_CACHE_TTL)
  : 10 // 10 seconds

export const REDIS_OTEL_SPAN_ID_CACHE_PREFIX = process.env.REDIS_OTEL_SPAN_ID_CACHE_PREFIX || 'otel_span_id:'
export const REDIS_OTEL_SPAN_ID_CACHE_TTL = process.env.REDIS_OTEL_SPAN_ID_CACHE_TTL
  ? Number(process.env.REDIS_OTEL_SPAN_ID_CACHE_TTL)
  : 15 // 10 seconds


export const REDIS_OTEL_FLOW_DATA_CACHE_PREFIX = process.env.REDIS_OTEL_FLOW_DATA_CACHE_PREFIX || 'flow:'
// A trace's flow is built once no spans of the trace have arrived for this long
export const FLOW_QUIET_PERIOD_MS = 1000 * (process.env.REDIS_OTEL_FLOW_KEY_CACHE_TTL
  ? Number(process.env.REDIS_OTEL_FLOW_KEY_CACHE_TTL)
  : 10) // 10 seconds


export const REDIS_DETECTIONS_CACHE_PREFIX = process.env.REDIS_DETECTIONS_CACHE_PREFIX || 'detection:'
export const REDIS_DETECTIONS_CACHE_TTL = process.env.REDIS_DETECTIONS_CACHE_TTL
  ? Number(process.env.REDIS_DETECTIONS_CACHE_TTL)
  : 90

export const REDIS_OTEL_INTEGRATION_STATUS_PREFIX = process.env.REDIS_OTEL_INTEGRATION_STATUS_PREFIX || 'otel_integration_state:'
export const REDIS_OTEL_INTEGRATION_STATUS_TTL = process.env.REDIS_OTEL_INTEGRATION_STATUS_TTL
  ? Number(process.env.REDIS_OTEL_INTEGRATION_STATUS_TTL)
  : 3 * 60

export const S3_DEBUG_SESSIONS_BUCKET = process.env.S3_DEBUG_SESSIONS_BUCKET || 'debug-sessions-bucket'
export const S3_PRIVATE_BUCKET = process.env.S3_PRIVATE_BUCKET || 'private-bucket'

export const ATTACHMENTS_MAX_FILE_SIZE = process.env.ATTACHMENTS_MAX_FILE_SIZE
  ? Number(process.env.ATTACHMENTS_MAX_FILE_SIZE)
  : 10 * 1024 * 1024 // 10 MB
export const ATTACHMENTS_ALLOWED_MIME_TYPES: string[] | undefined = process.env.ATTACHMENTS_ALLOWED_MIME_TYPES
  ? process.env.ATTACHMENTS_ALLOWED_MIME_TYPES.split(',')
  : undefined

export const FRONTEND_DOMAIN = process.env.FRONTEND_DOMAIN || 'localhost'
export const FRONTEND_PROTOCOL = process.env.FRONTEND_PROTOCOL || 'https'

export const CONTINUOUS_DEBUG_SESSION_MAX_DURATION_SECONDS = process.env.CONTINUOUS_DEBUG_SESSION_MAX_DURATION_SECONDS
  ? Number(process.env.CONTINUOUS_DEBUG_SESSION_MAX_DURATION_SECONDS)
  : 2 * 60 + 10

export const CONTINUOUS_DEBUG_SESSION_DEBOUNCE_SECONDS = process.env.CONTINUOUS_DEBUG_SESSION_DEBOUNCE_SECONDS
  ? Number(process.env.CONTINUOUS_DEBUG_SESSION_DEBOUNCE_SECONDS)
  : 40 + 10

export const OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sample_api_key'
export const OPENAI_ORG_ID = process.env.OPENAI_ORG_ID || 'sample_org_id'
export const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://openrouter.ai/api/v1'
export const DEFAULT_MODEL_NAME = process.env.DEFAULT_MODEL_NAME || 'openai/gpt-4.1-nano'

export const MULTIPLAYER_BASE_API_URL = process.env.MULTIPLAYER_BASE_API_URL || 'https://api.multiplayer.app'

// REDIS_ALER_RULES_* are the former, misspelled names - still read so existing deployments keep their overrides
export const REDIS_ALERT_RULES_CACHE_PREFIX = process.env.REDIS_ALERT_RULES_CACHE_PREFIX
  || process.env.REDIS_ALER_RULES_CACHE_PREFIX
  || 'alert_rules:'
const _REDIS_ALERT_RULES_CACHE_TTL = process.env.REDIS_ALERT_RULES_CACHE_TTL || process.env.REDIS_ALER_RULES_CACHE_TTL
export const REDIS_ALERT_RULES_CACHE_TTL = _REDIS_ALERT_RULES_CACHE_TTL
  ? Number(_REDIS_ALERT_RULES_CACHE_TTL)
  : 4 * 60

export const REDIS_ALERT_THRESHOLD_COOLDOWN_PREFIX = process.env.REDIS_ALERT_THRESHOLD_COOLDOWN_PREFIX || 'alert_threshold_cooldown:'

export const REDIS_AGENT_SESSION_PREFIX = process.env.REDIS_AGENT_SESSION_PREFIX || 'agent_session:'
export const REDIS_AGENT_SESSION_TTL = process.env.REDIS_AGENT_SESSION_TTL
  ? Number(process.env.REDIS_AGENT_SESSION_TTL)
  : 24 * 60 * 60

export const DEFAULT_AGENT_FIXABILITY_SCORE_THRESHOLD = process.env.DEFAULT_AGENT_FIXABILITY_SCORE_THRESHOLD
  ? Number(process.env.DEFAULT_AGENT_FIXABILITY_SCORE_THRESHOLD)
  : 70

// How long (ms) to wait for the first AI response before marking the chat as timedout.
// Defaults to 5 minutes.
export const CHAT_AI_RESPONSE_TIMEOUT_MS = process.env.CHAT_AI_RESPONSE_TIMEOUT_MS
  ? Number(process.env.CHAT_AI_RESPONSE_TIMEOUT_MS)
  : 5 * 60 * 1000

// Number of consecutive timeouts for a single agent before it is marked as errored.
export const AGENT_CONSECUTIVE_TIMEOUT_LIMIT = process.env.AGENT_CONSECUTIVE_TIMEOUT_LIMIT
  ? Number(process.env.AGENT_CONSECUTIVE_TIMEOUT_LIMIT)
  : 2

// Grace period (ms) after an agent's socket disappears before it is hard-reaped
// (chats failed, issues released, agent doc deleted). Must comfortably exceed a
// socket.io reconnect after a network blip or a rolling deploy of this service.
// Defaults to 5 minutes.
export const AGENT_DISCONNECT_GRACE_MS = process.env.AGENT_DISCONNECT_GRACE_MS
  ? Number(process.env.AGENT_DISCONNECT_GRACE_MS)
  : 5 * 60 * 1000
