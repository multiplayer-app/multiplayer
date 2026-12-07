export const CORS_DOMAIN = process.env.CORS_DOMAIN || '*'
export const COOKIE_NAME = process.env.COOKIE_NAME || 'Multiplayer_SID'
export const PORT = process.env.PORT || '3000'
export const API_PROTOCOL = process.env.API_PROTOCOL || 'http'
export const API_PREFIX = process.env.API_PREFIX || '/v0/collaboration'
export const SWAGGER_ENABLED = (process.env.SWAGGER_ENABLED || 'false') === 'true'

// Redis stream the API service publishes entity/branch/comment events to, and the consumer
// group this service reads it as
export const REDIS_EVENT_STREAM_KEY = process.env.REDIS_EVENT_STREAM_KEY || 'multiplayer:events'
export const REDIS_EVENT_STREAM_GROUP = process.env.REDIS_EVENT_STREAM_GROUP || 'collaboration'
// An event older than this is not pushed to the clients anymore: they replace what they show
// with what a push carries, and by then they may show something newer
export const EVENT_PUSH_MAX_AGE_MS = process.env.EVENT_PUSH_MAX_AGE_MS
  ? Number(process.env.EVENT_PUSH_MAX_AGE_MS)
  : 60 * 1000

export const API_SERVICE_URI = process.env.API_SERVICE_URI || 'http://localhost:3001/v0/api'
export const INTERNAL_API_SERVICE_URI = process.env.INTERNAL_API_SERVICE_URI || 'http://localhost:3001/internal/v0/api'

export const ENTITY_UPDATES_TOPIC = process.env.ENTITY_UPDATES_TOPIC || 'entity_updates'
export const KAFKA_SESSION_NOTES_UPDATE_TOPIC = process.env.KAFKA_SESSION_NOTES_UPDATE_TOPIC || 'session_notes_updates'
export const WS_ADAPTER_KEY = `ws-${process.env.npm_package_name}-${process.env.NODE_ENV || 'dev'}`
