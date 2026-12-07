import type { Request, Response, NextFunction } from 'express'
import mongo from '@multiplayer/mongo'
import { Store } from '../../store'
import { kafkaConsumer } from '../../libs'
import * as EventConsumer from '../../events'

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    return res.status(200).json({
      mongodb: mongo.connected(),
      clickhouse: await Store.connected(),
      kafka: await kafkaConsumer.isConnected(),
      // For information: null when Redis or the stream cannot be read
      eventStream: await EventConsumer.getStats() || null,
    })
  } catch (err) {
    return next(err)
  }
}
