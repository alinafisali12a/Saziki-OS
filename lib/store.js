import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs'
import path from 'path'
import config from '../config.js'
import logger from './print.js'

const MAX_MESSAGES_PER_CHAT = 200

let store = null
let persistTimer = null

const ensureDir = (file) => {
  const dir = path.dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

const chatBucket = (messages, jid) => {
  if (!messages[jid]) messages[jid] = { map: {}, order: [] }
  return messages[jid]
}

const putMessage = (messages, jid, id, value) => {
  if (!jid || !id) return
  const bucket = chatBucket(messages, jid)
  if (!bucket.map[id]) {
    bucket.order.push(id)
    if (bucket.order.length > MAX_MESSAGES_PER_CHAT) {
      const oldest = bucket.order.shift()
      delete bucket.map[oldest]
    }
  }
  bucket.map[id] = value
}

const createMemoryStore = () => {
  const instance = {
    contacts: {},
    chats: {},
    messages: {},
    groupMetadata: {},
    bind(ev) {
      if (!ev?.on) return instance
      ev.on('contacts.upsert', (contacts = []) => {
        for (const contact of contacts) {
          if (!contact?.id) continue
          instance.contacts[contact.id] = { ...(instance.contacts[contact.id] || {}), ...contact }
        }
      })
      ev.on('contacts.update', (updates = []) => {
        for (const contact of updates) {
          if (!contact?.id) continue
          instance.contacts[contact.id] = { ...(instance.contacts[contact.id] || {}), ...contact }
        }
      })
      ev.on('chats.upsert', (chats = []) => {
        for (const chat of chats) {
          if (!chat?.id) continue
          instance.chats[chat.id] = { ...(instance.chats[chat.id] || {}), ...chat }
        }
      })
      ev.on('chats.update', (updates = []) => {
        for (const chat of updates) {
          if (!chat?.id) continue
          instance.chats[chat.id] = { ...(instance.chats[chat.id] || {}), ...chat }
        }
      })
      ev.on('groups.update', (updates = []) => {
        for (const group of updates) {
          if (!group?.id) continue
          instance.groupMetadata[group.id] = { ...(instance.groupMetadata[group.id] || {}), ...group }
        }
      })
      ev.on('group-participants.update', (update) => {
        if (!update?.id || !instance.groupMetadata[update.id]) return
        const meta = instance.groupMetadata[update.id]
        if (!Array.isArray(meta.participants)) return
        const action = update.action
        const participants = update.participants || []
        if (action === 'add') {
          for (const p of participants) {
            const id = typeof p === 'string' ? p : p.id
            if (id && !meta.participants.some((x) => x.id === id)) meta.participants.push({ id })
          }
        } else if (action === 'remove') {
          const ids = new Set(participants.map((p) => (typeof p === 'string' ? p : p.id)))
          meta.participants = meta.participants.filter((x) => !ids.has(x.id))
        }
      })
      ev.on('messages.upsert', ({ messages = [] }) => {
        for (const msg of messages) {
          const jid = msg?.key?.remoteJid
          const id = msg?.key?.id
          if (!jid || !id) continue
          putMessage(instance.messages, jid, id, msg)
        }
      })
      ev.on('messages.update', (updates = []) => {
        for (const item of updates) {
          const jid = item?.key?.remoteJid
          const id = item?.key?.id
          if (!jid || !id) continue
          const bucket = instance.messages[jid]
          const prev = bucket?.map?.[id]
          if (prev) bucket.map[id] = { ...prev, ...item.update, key: prev.key }
        }
      })
      return instance
    },
    loadMessage(jid, id) {
      return instance.messages?.[jid]?.map?.[id] || null
    },
    async getMessage(key) {
      if (!key?.remoteJid || !key?.id) return undefined
      const found = instance.messages?.[key.remoteJid]?.map?.[key.id]
      return found?.message || found || undefined
    },
    toJSON() {
      const messages = {}
      for (const [jid, bucket] of Object.entries(instance.messages || {})) {
        messages[jid] = bucket.order.map((id) => bucket.map[id]).filter(Boolean)
      }
      return {
        contacts: instance.contacts,
        chats: instance.chats,
        groupMetadata: instance.groupMetadata,
        messages
      }
    },
    fromJSON(data = {}) {
      instance.contacts = data.contacts || {}
      instance.chats = data.chats || {}
      instance.groupMetadata = data.groupMetadata || {}
      instance.messages = {}
      const rawMessages = data.messages || {}
      for (const [jid, list] of Object.entries(rawMessages)) {
        const items = Array.isArray(list) ? list : Object.values(list || {})
        for (const msg of items) {
          const id = msg?.key?.id
          if (id) putMessage(instance.messages, jid, id, msg)
        }
      }
      return instance
    }
  }
  return instance
}

export const createStore = () => {
  if (store) return store
  store = createMemoryStore()
  return store
}

export const getStore = () => store || createStore()

export const bindStore = (ev) => {
  const instance = getStore()
  instance.bind(ev)
  if (!persistTimer) {
    loadStore()
    startPersistence()
  }
  return instance
}

export const loadStore = () => {
  const instance = getStore()
  try {
    if (!existsSync(config.storeFile)) return instance
    const raw = readFileSync(config.storeFile, 'utf-8')
    if (!raw.trim()) return instance
    const data = JSON.parse(raw)
    instance.fromJSON(data)
    logger.info(`Store loaded (${Object.keys(data.messages || {}).length} chats)`)
  } catch (err) {
    logger.warn(`Failed to load store: ${err.message}`)
  }
  return instance
}

export const persistStore = () => {
  const instance = getStore()
  try {
    ensureDir(config.storeFile)
    writeFileSync(config.storeFile, JSON.stringify(instance.toJSON(), null, 0))
  } catch (err) {
    logger.warn(`Failed to persist store: ${err.message}`)
  }
}

export const startPersistence = () => {
  if (persistTimer) return
  persistTimer = setInterval(persistStore, 30_000)
  if (typeof persistTimer.unref === 'function') persistTimer.unref()
}

export const stopPersistence = () => {
  if (!persistTimer) return
  clearInterval(persistTimer)
  persistTimer = null
}

export const getMessage = async (key) => {
  try {
    const instance = getStore()
    if (instance && typeof instance.getMessage === 'function') {
      const message = await instance.getMessage(key)
      if (message) return message
    }
    if (instance && key?.remoteJid && key?.id) {
      const found = instance.messages?.[key.remoteJid]?.map?.[key.id]
      if (found?.message) return found.message
    }
  } catch {
    // ignore
  }
  return undefined
}

export const cachedGroupMetadata = async (jid) => {
  const instance = getStore()
  if (!instance) return undefined
  if (instance.groupMetadata?.[jid]) return instance.groupMetadata[jid]
  return undefined
}

export const getChatMessages = (jid) => {
  const instance = getStore()
  const bucket = instance?.messages?.[jid]
  if (!bucket) return []
  return bucket.order.map((id) => bucket.map[id]).filter(Boolean)
}

export default {
  createStore,
  getStore,
  bindStore,
  loadStore,
  persistStore,
  startPersistence,
  stopPersistence,
  getMessage,
  cachedGroupMetadata,
  getChatMessages
}
