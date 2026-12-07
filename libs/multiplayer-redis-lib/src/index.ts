import * as redis from 'redis'
import type { RedisClientType, SetOptions } from 'redis'
import logger from '@multiplayer/logger'
import { REDIS_URI as _REDIS_URI } from './config'
import * as stream from './stream'
import type {
  StreamConsumeOptions,
  StreamConsumer,
  StreamGroupStats,
  StreamMessageInfo,
  StreamPublishOptions,
} from './stream'

export type {
  StreamConsumeOptions,
  StreamConsumer,
  StreamGroupStats,
  StreamMessageInfo,
  StreamPublishOptions,
}

export const REDIS_URI = _REDIS_URI

const REDIS_URI_MASKED = REDIS_URI?.replace(/:\/\/(.*):(.*)@/, '://***:***@')

export type RedisClient = RedisClientType<any, any, any, 2, {}>

export let client: RedisClient

export const createClient = (redisUri?: string): RedisClient => {
  const _client = redis.createClient({
    url: redisUri || REDIS_URI,
    // Pin the node-redis v4/v5 wire protocol and defaults: v6 switched to RESP3 (different reply
    // shapes, Redis >= 6 only), a 5s command timeout and a 30s keep-alive delay.
    RESP: 2,
    commandOptions: { timeout: undefined },
    socket: { keepAliveInitialDelay: 5000 },
  })
    .on(
      'error',
      err => logger.error(err, '[REDIS] Redis Client Error'),
    )

  return _client
}

export const connect = async () => {
  try {
    if (!client) {
      client = createClient()
    }

    if (!client.isReady && !client.isOpen) {
      logger.info(`[REDIS] Trying to connect ${REDIS_URI_MASKED}`)
      await client.connect()

      logger.info(`[REDIS] Connected to ${REDIS_URI_MASKED}`)
    }

    return client
  } catch (error: any) {
    if (!error.stack) {
      throw new Error(error)
    }

    throw error
  }
}

export const disconnect = async () => {
  if (client) {
    await client.destroy()
    logger.info(`[REDIS] Disconnected from ${REDIS_URI_MASKED}`)
  }
}

export const get = async (key: string) => {
  try {
    const value = await client.get(key)

    if (
      value?.startsWith('{')
      || value?.startsWith('[')
    ) {
      try {
        return JSON.parse(value)
      } catch (e) {
        return value
      }
    } else {
      return value
    }
  } catch (error: any) {
    if (!error.stack) {
      throw new Error(error)
    }

    throw error
  }
}

export const set = async (
  key: string,
  value: any,
  expireInSeconds?: number,
  customOptions?: SetOptions,
) => {
  try {
    const _value = typeof value === 'object'
      ? JSON.stringify(value)
      : value

    const options: SetOptions = customOptions || {}

    if (expireInSeconds) {
      options.EX = expireInSeconds
    }

    return client.set(
      key,
      _value,
      options,
    )
  } catch (error: any) {
    if (!error.stack) {
      throw new Error(error)
    }

    throw error
  }
}

export const del = async (key: string | string[]) => {
  await client.del(key)
}

export const deleteByPattern = async (keyPattern: string) => {
  try {
    // Iterators yield whole SCAN batches since node-redis v5; a batch can be empty.
    for await (const keys of client.scanIterator({
      TYPE: 'string',
      MATCH: keyPattern,
      COUNT: 100,
    })) {
      if (!keys.length) {
        continue
      }

      logger.debug({ keys }, '[REDIS] Unlinking keys')
      await client.unlink(keys)
    }
  } catch (error: any) {
    if (!error.stack) {
      throw new Error(error)
    }

    throw error
  }
}

export const mget = async (keys: string[]) => {
  try {
    const values = await client.mGet(keys)

    return values.map(value => {
      if (value?.startsWith('{')) {
        try {
          return JSON.parse(value)
        } catch (e) {
          return value
        }
      } else {
        return value
      }
    })
  } catch (error: any) {
    if (!error.stack) {
      throw new Error(error)
    }

    throw error
  }
}

export const ping = async (clientToPing?: RedisClient) => {
  const clientToCheck = clientToPing || client

  if (!clientToCheck || !clientToCheck.isReady) {
    return false
  }
  try {
    const res = await clientToCheck.ping()
    return res.toLowerCase() === 'pong'
  } catch (err) {
    return false
  }
}

export const mset = async (
  payload: { key: string, value: any }[],
  expireInSeconds?: number,
) => {
  try {
    const data: string[] = []

    for (let i = 0; i < payload.length; i++) {
      const _value = typeof payload[i].value === 'object'
        ? JSON.stringify(payload[i].value)
        : payload[i].value

      data.push(payload[i].key, _value)
    }

    await client.mSet(data)

    if (expireInSeconds) {
      await Promise.all(
        payload
          .map(({ key }) => client.expire(key, expireInSeconds)),
      )
    }
  } catch (error: any) {
    if (!error.stack) {
      throw new Error(error)
    }

    throw error
  }
}

export const lockKey = async (
  key: string,
  expireInSeconds = 10,
): Promise<boolean> => {
  try {
    const options: SetOptions = {
      NX: true,
      EX: expireInSeconds,
    }

    const lockAcquired = await client.set(key, '1', options)

    if (lockAcquired) {
      return true
    }

    return false
  } catch (error: any) {
    if (!error.stack) {
      throw new Error(error)
    }

    throw error
  }
}

const connected = (): RedisClient => {
  if (!client) {
    throw new Error('[REDIS] Not connected')
  }

  return client
}

export const publishToStream = async (
  key: string,
  message: unknown,
  options?: StreamPublishOptions,
): Promise<string> => stream.publish(connected(), key, message, options)

// Each consumer reads on a connection of its own, and acknowledges on the shared one, which
// has to be connected (connect())
export const consumeStream = <T = any>(options: StreamConsumeOptions<T>): StreamConsumer =>
  stream.consume(createClient(), connected, options)

export const getStreamGroupStats = async (
  key: string,
  group: string,
): Promise<StreamGroupStats | undefined> => stream.groupStats(connected(), key, group)

export default {
  connect,
  disconnect,
  createClient,
  get,
  set,
  del,
  deleteByPattern,
  mset,
  mget,
  ping,
  lockKey,
  publishToStream,
  consumeStream,
  getStreamGroupStats,
}
