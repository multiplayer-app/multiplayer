import * as fs from 'fs'
const PackageJson = JSON.parse(fs.readFileSync(`${process.cwd()}/package.json`, 'utf-8'))

export const SERVICE_NAME = PackageJson.name.split('/').pop() || 'unknown'
export const KAFKA_URI = (process.env.KAFKA_URI as string || 'localhost:29092').split(',')
export const KAFKA_CLIENT_ID = process.env.KAFKA_CLIENT_ID as string || SERVICE_NAME
export const KAFKA_SESSION_TIMEOUT = Number.parseInt(process.env.KAFKA_SESSION_TIMEOUT || '30000')

// Auth mechanism for the Kafka broker connection. Defaults to plaintext
// (self-hosted Kafka, existing AWS/on-prem setup). Set to 'gcp-oauthbearer'
// to connect to Google Cloud Managed Service for Apache Kafka, which
// requires SASL_SSL + OAUTHBEARER using the pod's attached GCP service
// account (Workload Identity) instead of static credentials.
export const KAFKA_AUTH_MECHANISM = process.env.KAFKA_AUTH_MECHANISM as string || 'plain'

// Whether producers/consumers ask the broker to auto-create a topic they
// reference but that doesn't exist (kafkajs `allowAutoTopicCreation`, which
// kafkajs itself defaults to true). Off unless explicitly 'true': deployed
// clusters must provision topics up front, so a missing or misspelled topic
// fails instead of silently appearing with broker defaults (1 partition).
// Same name as the Bitnami broker setting, so a single value in the local
// compose/pm2 setups drives both the broker and the clients. The broker
// still has the final say: a topic is only created if it allows it too.
export const KAFKA_CFG_AUTO_CREATE_TOPICS_ENABLE = process.env.KAFKA_CFG_AUTO_CREATE_TOPICS_ENABLE === 'true'
