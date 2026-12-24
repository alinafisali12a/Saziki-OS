import config from './config.js'
import logger from './lib/print.js'
import { serializeMessage } from './lib/simple.js'
import { handleMessage, isOwner } from './handler.js'
import {
  enforceProtection,
  handleParticipantGuard,
  handleGroupEditGuard,
  handleAntiDelete,
  handleAntiCall
} from './lib/protection.js'

const processedMessages = new Set()

const rememberProcessed = (id) => {
  if (!id) return true
  if (processedMessages.has(id)) return false
  processedMessages.add(id)
  if (processedMessages.size > 5000) {
    const first = processedMessages.values().next().value
    processedMessages.delete(first)
  }
  return true
}

const handleUpsert = async (conn, payload) => {
  const { messages, type } = payload
  if (type !== 'notify' && type !== 'append') return

  for (const raw of messages || []) {
    const id = raw.key?.id
    if (!rememberProcessed(id)) continue

    await handleAntiDelete(conn, raw).catch((err) => logger.warn(`anti-delete: ${err.message}`))

    let m
    try {
      m = await serializeMessage(conn, raw, { ownerNumbers: config.ownerNumbers })
    } catch (err) {
      logger.warn(`Serialization failed: ${err.message}`)
      continue
    }

    if (!m.chat) continue
    if (m.isNewsletter) continue
    if (config.ignoreBroadcast && m.isBroadcast) continue
    if (config.selfMode && !m.fromMe && !isOwner(m)) continue

    if (config.readMessages) {
      if (!m.chat?.endsWith('@lid')) {
        conn.readMessages([m.key]).catch(() => {})
      }
    }

    if (!m.fromMe) {
      try {
        if (await enforceProtection(conn, m)) continue
      } catch (err) {
        logger.warn(`Protection failed: ${err.message}`)
      }
    }

    try {
      await handleMessage(conn, m)
    } catch (err) {
      logger.error(`Message handling failed: ${err.message}`)
    }
  }
}

const registerEvents = (conn) => {
  conn.ev.on('messages.upsert', (payload) => {
    handleUpsert(conn, payload).catch((err) => logger.error(`messages.upsert failed: ${err.message}`))
  })
  conn.ev.on('group-participants.update', (update) => {
    handleParticipantGuard(conn, update).catch((err) => logger.warn(`group-participants.update failed: ${err.message}`))
  })
  conn.ev.on('groups.update', (updates) => {
    handleGroupEditGuard(conn, updates).catch((err) => logger.warn(`groups.update failed: ${err.message}`))
  })
  conn.ev.on('call', (calls) => {
    handleAntiCall(conn, calls).catch((err) => logger.warn(`call handler failed: ${err.message}`))
  })
  conn.ev.on('groups.upsert', () => {})
}

export const startMessageHandler = (conn) => {
  registerEvents(conn)
  logger.info('Message handler active')
  return conn
}

export default { startMessageHandler }
