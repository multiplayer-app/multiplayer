import type { Request, Response, NextFunction } from 'express'
import mongo from '@multiplayer/mongo'
import { Store } from '../../store'
import * as StoreLeaderElection from '../../store/leader-election'
import { kafkaConsumer, kafkaStoreConsumer } from '../../libs'
import * as EventConsumer from '../../events'
import { ANALYTICS_DB_ENGINE } from '../../config'

export default async (req: Request, res: Response, next: NextFunction) => {
  try {
    return res.status(200).json({
      mongodb: mongo.connected(),
      clickhouse: await Store.connected(),
      kafka: await kafkaConsumer.isConnected(),
      // null where this replica isn't meant to run it: in duckdb mode only the store
      // leader consumes the store topics
      kafkaStore: ANALYTICS_DB_ENGINE === 'duckdb' && !StoreLeaderElection.isLeader()
        ? null
        : await kafkaStoreConsumer.isConnected(),
      // For information: null when Redis or the stream cannot be read
      eventStream: await EventConsumer.getStats() || null,
    })
  } catch (err) {
    return next(err)
  }
}
