import { Consumer, ConsumerRunConfig, Message } from 'kafkajs'
import logger from '@multiplayer/logger'
import { Timer } from '@multiplayer/util'
import { kafka } from './kafka'
import { KAFKA_SESSION_TIMEOUT, KAFKA_CFG_AUTO_CREATE_TOPICS_ENABLE } from './config'
import { withTopics } from './errors'

export type KafkaConsumerListener = (key, value) => void | Promise<void>
export class KafkaConsumer {
  private consumer: Consumer
  private listeners: Record<string, KafkaConsumerListener[]> = {}
  private lastHeartbeat: number = 0
  // This consumer's id in its group while it is a member: set on joining, cleared when
  // it stops. The group can be healthy without this consumer in it.
  private memberId: string | null = null
  private crashListeners: Array<(error: Error) => void> = []

  constructor(groupId: string) {
    this.consumer = kafka.consumer({
      groupId,
      sessionTimeout: KAFKA_SESSION_TIMEOUT,
      allowAutoTopicCreation: KAFKA_CFG_AUTO_CREATE_TOPICS_ENABLE,
    })
    this.consumer.on(this.consumer.events.HEARTBEAT, ({ timestamp }) => {
      this.lastHeartbeat = timestamp
    })
    this.consumer.on(this.consumer.events.GROUP_JOIN, ({ payload }) => {
      this.memberId = payload.memberId
    })
    const leftGroup = () => {
      this.memberId = null
      this.lastHeartbeat = 0
    }
    this.consumer.on(this.consumer.events.STOP, leftGroup)
    this.consumer.on(this.consumer.events.DISCONNECT, leftGroup)
    this.consumer.on(this.consumer.events.REQUEST_TIMEOUT, ({ timestamp }) => {
      this.lastHeartbeat = 0
    })
    this.consumer.on(this.consumer.events.CRASH, ({ payload }) => {
      leftGroup()
      if (!payload.restart) {
        this.crashListeners.forEach(listener => listener(payload.error))
      }
    })
  }

  /**
   * Called when kafkajs stops the consumer for good: an error it doesn't restart from
   * (e.g. an authorization failure while joining the group). Retriable errors are
   * restarted by kafkajs itself. listen() doesn't report these: kafkajs joins the
   * group after run() has resolved, so they surface only here. The consumer is
   * disconnected by then; connect() and listen() start it again.
   */
  public onCrash(listener: (error: Error) => void) {
    this.crashListeners.push(listener)
  }

  /**
   * Whether this consumer is consuming: a member of its group, heartbeating, or in a
   * group that is (re)balancing with it as a member.
   */
  public async isConnected() {
    if (!this.memberId) {
      return false
    }
    if (Date.now() - this.lastHeartbeat < KAFKA_SESSION_TIMEOUT) {
      return true
    }
    try {
      const { state, members } = await this.consumer.describeGroup()
      return ['CompletingRebalance', 'PreparingRebalance', 'Stable'].includes(state)
        && members.some(({ memberId }) => memberId === this.memberId)
    } catch (err) {
      return false
    }
  }

  public async connect() {
    await this.consumer.connect()
  }

  public async disconnect() {
    await this.consumer.disconnect()
  }

  public async subscribe(topic: string, listener: KafkaConsumerListener) {
    logger.info({ topic }, '[KAFKAJS] Subscribing for topic')

    if (!this.listeners[topic]) {
      this.listeners[topic] = []
    }
    this.listeners[topic].push(listener)
  }

  private async listenFnWrapper(
    topic: string,
    message: Message,
  ) {

    const parseStartTime = Timer.startTimer()
    try {
      if (!this.listeners[topic]?.length) {
        logger.error(`[KAFKAJS] Missing handler for topic ${topic}`)
      }

      if (!message?.value) {
        return
      }

      const key = message?.key?.toString('utf8')
      const value = JSON.parse(message.value.toString('utf8'))

      logger.trace(
        {
          topic,
          key,
          value,
        },
        `[KAFKAJS] Received message from topic ${topic}`,
      )

      await Promise.all(this.listeners[topic].map(func => func(key, value)))

      logger.debug({
        key,
        topic,
        duration: Timer.getDuration(parseStartTime),
      }, '[KAFKAJS] Done with processing data from kafka')
    } catch (err) {
      logger.error(err, '[KAFKAJS] Error on handling incoming message')
    }
  }

  public async listen(options: Omit<ConsumerRunConfig, 'eachMessage' | 'eachBatch'> & { fromBeginning?: boolean } = {
    partitionsConsumedConcurrently: 3, autoCommit: true,
  }) {
    const { fromBeginning = true, ...runOptions } = options
    const topics = Object.keys(this.listeners)

    try {
      await this.consumer.subscribe({
        topics,
        fromBeginning,
      })
    } catch (err) {
      throw withTopics('Subscribing to (one or more of) topics', topics, err)
    }

    await this.consumer.run({
      autoCommit: true,
      ...runOptions,
      eachMessage: async ({ topic, message }) => this.listenFnWrapper(topic, message),
    })
  }
}
