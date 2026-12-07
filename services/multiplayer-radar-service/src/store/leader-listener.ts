import logger from '@multiplayer/logger'
import { localStore } from './index'
import * as StoreRpc from './remote/rpc'
import type { StoreRpcRequest, StoreRpcOp } from './remote/types'

// Leader-side handler for the store RPC (see remote.store.ts). Started on leadership
// gain, stopped on loss (src/app.ts leadership hooks) - only the current leader is ever
// serving the request list, so a request is only ever taken by whichever replica can
// actually serve it. Dispatches straight to localStore, never to the Store facade, which
// structurally rules out a forward loop.
const handlers: Record<StoreRpcOp, (args: unknown[]) => Promise<unknown>> = {
  select: ([table, filter, cursor, selectFields, join, groupBy, sortOptions]: any) =>
    localStore.select(table, filter, cursor, selectFields, join, groupBy, sortOptions),
  countTotal: ([table, filter, join]: any) =>
    localStore.countTotal(table, filter, join),
  insert: ([table, data, asyncInsert]: any) =>
    localStore.insert(table, data, asyncInsert),
  remove: ([table, filter]: any) =>
    localStore.remove(table, filter),
  moveDataToS3: ([absoluteS3FileUrl, table, filter, s3AccessKeyId, secretAccessKey, replace, sessionToken]: any) =>
    localStore.moveDataToS3(absoluteS3FileUrl, table, filter, s3AccessKeyId, secretAccessKey, replace, sessionToken),
}

const handleRequest = async ({ op, args }: StoreRpcRequest): Promise<unknown> => {
  const handler = handlers[op]

  if (!handler) {
    throw new Error(`[STORE-LEADER] Unknown store RPC op: ${op}`)
  }

  return handler(args)
}

let server: StoreRpc.RpcServer | undefined

export const start = async (): Promise<void> => {
  if (server) {
    return
  }

  server = StoreRpc.serve(handleRequest, { concurrency: 10 })

  logger.info('[STORE-LEADER] Listening for store RPC requests')
}

export const stop = async (): Promise<void> => {
  const stopping = server
  server = undefined

  await stopping?.stop()
}
