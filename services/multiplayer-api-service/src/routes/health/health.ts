import type { Request, Response, NextFunction } from 'express'
import redis from '@multiplayer/redis'
import mongo from '@multiplayer/mongo'

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    return res.status(200).json({
      mongodb: mongo.connected(),
      redis: await redis.ping(),
    })
  } catch (err) {
    return next(err)
  }
}
