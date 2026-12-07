import { Request, Response, NextFunction } from 'express'
import mongo from '@multiplayer/mongo'
import { redisPubClient, redisSubClient } from '../../socketio'
import { kafkaProducer } from '../../kafka'
import redis from '@multiplayer/redis'
import { REDIS_EVENT_STREAM_GROUP, REDIS_EVENT_STREAM_KEY } from '../../config'

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    return res.status(200).json({
      mongodb: mongo.connected(),
      redisPubClient: await redis.ping(redisPubClient),
      redisSubClient: await redis.ping(redisSubClient),
      kafka: kafkaProducer.isConnected(),
      // For information: null when Redis or the stream cannot be read
      eventStream: await redis.getStreamGroupStats(REDIS_EVENT_STREAM_KEY, REDIS_EVENT_STREAM_GROUP)
        .catch(() => undefined) || null,
    })
  } catch (err) {
    return next(err)
  }
}
