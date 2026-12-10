// kafkajs errors don't say which topic they're about ("This server does not host
// this topic-partition"), which makes a missing topic hard to find from the logs.
export const withTopics = (action: string, topics: string[], err: unknown): Error => {
  const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  const error = new Error(`[KAFKAJS] ${action} [${topics.join(', ')}] failed: ${reason}`)
  Object.assign(error, { cause: err })
  return error
}
