# Redis lib

## Environment variables:

| Variable name                                   | Description                              | Required | Default                                       |
|-------------------------------------------------|------------------------------------------|----------|-----------------------------------------------|
| `REDIS_URI`                                     | Connection URI                           |   ✘      | `redis://localhost:6379`                      |

## Streams

Events that several services each need to handle go through a Redis stream (Redis 5.0 or later):

```ts
// Publisher
await redis.publishToStream('multiplayer:events', { type: 'ENTITY_CREATE', variables })

// Consumer: every group gets every message, one consumer (replica) of a group handles it
const consumer = redis.consumeStream({
  key: 'multiplayer:events',
  group: 'radar',
  concurrency: 3,
  handler: async (message, { id, ageMs }) => { /* ... */ },
})

await consumer.stop()

// How far behind a group is: { length, pending, lag (Redis 7.0+), consumers }
await redis.getStreamGroupStats('multiplayer:events', 'radar')
```

- The shared client has to be connected (`redis.connect()`): a consumer reads on a connection of its own and acknowledges on the shared one.
- A publish fails after `timeoutMs` (5 seconds by default) when Redis does not answer.
- Up to `concurrency` messages are handled at once; a slow one holds only its own slot.
- A handler that throws is called once more at once; the message is then dropped and logged.
- A message that is not handled within `handlerTimeoutMs` (2 minutes by default) is given up on and logged. Its handler is not cancelled.
- A message whose consumer died while handling it is taken over by another consumer of the group after `claimIdleMs` (5 minutes by default), at most 3 times. Dead consumers are removed from the group.
- The handler gets the age of the message (`ageMs`), so a consumer for which a late message is worse than none can skip it.
- The publisher's trace context travels with the message, and the handler runs in a span of that trace.
- The stream keeps about its latest `maxLength` messages (10000 by default), handled or not. A consumer group that is further behind than that many messages misses the oldest ones.
- The stream key must not be evicted: with a `maxmemory-policy` of `allkeys-*`, Redis can drop the stream and the messages not yet handled with it.
