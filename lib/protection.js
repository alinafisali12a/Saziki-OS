import config from '../config.js'
import logger from './print.js'
import { getSettings } from './settings.js'
import {
  addWarning,
  isMuted,
  muteUser,
  addLog,
  isMonitored,
  recordCallHit
} from './moderation.js'
import { displayNum, digitsOf, monitorCard, isBotJid } from './group-tools.js'
import { getMessage } from './store.js'
import { buildWelcomeCard } from './welcomeCard.js'
import { getCustom, renderText } from './welcomeText.js'
import fs from 'node:fs'

const isOwnerMsg = (m) => {
  if (m.senderIsOwner) return true
  const digits = digitsOf(m.sender)
  return config.ownerNumbers.includes(digits)
}

const LINK_REGEX = /(https?:\/\/|www\.)[^\s]+/i
const GROUP_LINK_REGEX = /chat\.whatsapp\.com\/[A-Za-z0-9]+/i
const BADWORDS = [
  'anjing', 'bangsat', 'kontol', 'memek', 'jancok', 'jancuk', 'ngentot',
  'bajingan', 'keparat', 'tolol', 'goblok', 'bego', 'asu', 'pantek'
]

const floodMap = new Map()
const WARN_LIMIT = 3

const exempt = (m) => Boolean(m.fromMe || m.senderIsOwner || isOwnerMsg(m) || m.senderIsAdmin)

const deleteMsg = async (conn, m) => {
  try {
    await conn.sendMessage(m.chat, { delete: m.key })
  } catch (err) {
    logger.warn(`Delete failed: ${err.message}`)
  }
}

const mention = (jid) => `@${displayNum(jid)}`

const punish = async (conn, m, reason, { kick = false, muteMs = 0 } = {}) => {
  const settings = getSettings(m.chat)
  const count = addWarning(m.chat, m.sender, reason)
  await deleteMsg(conn, m)
  const text = `${mention(m.sender)} ${reason} (warn ${count}/${settings.warnLimit || WARN_LIMIT})`
  await conn.sendMessage(m.chat, { text, mentions: [m.sender] }).catch(() => {})
  if (muteMs) muteUser(m.chat, m.sender, muteMs)
  const limit = settings.warnLimit || WARN_LIMIT
  if ((kick || count >= limit) && m.botIsAdmin) {
    try {
      await conn.groupParticipantsUpdate(m.chat, [m.sender], 'remove')
      addLog(m.chat, { action: 'AUTO KICK', user: displayNum(m.sender), detail: reason })
      await conn.sendMessage(m.chat, {
        text: `${mention(m.sender)} dikeluarkan (${reason}).`,
        mentions: [m.sender]
      }).catch(() => {})
    } catch (err) {
      logger.warn(`Auto kick failed: ${err.message}`)
    }
  }
  return true
}

const hasLink = (text) => LINK_REGEX.test(text || '') || GROUP_LINK_REGEX.test(text || '')

const hasBadWord = (text) => {
  const raw = String(text || '').toLowerCase()
  if (!raw) return false
  return BADWORDS.some((word) => new RegExp(`\\b${word}\\b`, 'i').test(raw))
}

const isSticker = (m) => /stickerMessage/i.test(m.mtype || '')
const isVoice = (m) => /audioMessage/i.test(m.mtype || '') && Boolean(m.msg?.ptt || m.message?.audioMessage?.ptt)
const isMedia = (m) => /imageMessage|videoMessage|documentMessage|audioMessage|stickerMessage/i.test(m.mtype || '')
const mentionCount = (m) => (m.mentionedJid || []).length

const floodHit = (sender, windowMs, max) => {
  const now = Date.now()
  let entry = floodMap.get(sender)
  if (!entry || now - entry.start > windowMs) {
    entry = { start: now, count: 0 }
    floodMap.set(sender, entry)
  }
  entry.count += 1
  return entry.count > max
}

export const enforceProtection = async (conn, m) => {
  if (!m?.isGroup || exempt(m)) return false
  const settings = getSettings(m.chat)

  if (isMuted(m.chat, m.sender)) {
    await deleteMsg(conn, m)
    return true
  }

  if (settings.antiBot && m.isBot && !isBotJid(conn, m.sender)) {
    return punish(conn, m, 'bot lain terdeteksi', { kick: true })
  }

  if (settings.antiLink && hasLink(m.text)) {
    return punish(conn, m, 'tautan tidak diizinkan')
  }

  if (settings.antiBadword && hasBadWord(m.text)) {
    return punish(conn, m, 'kata terlarang')
  }

  if (settings.antiSticker && isSticker(m)) {
    return punish(conn, m, 'sticker tidak diizinkan')
  }

  if (settings.antiVoice && isVoice(m)) {
    return punish(conn, m, 'pesan suara tidak diizinkan')
  }

  if (settings.antiMedia && isMedia(m) && !isSticker(m)) {
    return punish(conn, m, 'media tidak diizinkan')
  }

  if (settings.antiTag && mentionCount(m) >= 5) {
    return punish(conn, m, 'tag massal tidak diizinkan')
  }

  if (settings.antiFlood || settings.antiSpam) {
    const windowMs = config.antiSpam.windowMs
    const max = config.antiSpam.maxMessages
    if (floodHit(m.sender, windowMs, max)) {
      muteUser(m.chat, m.sender, config.antiSpam.muteMs)
      return punish(conn, m, 'spam/flood terdeteksi', { muteMs: config.antiSpam.muteMs })
    }
  }

  return false
}

export const notifyMonitor = async (conn, groupId, payload) => {
  if (!isMonitored(groupId) && !getSettings(groupId).monitor) return
  try {
    const metadata = await conn.getGroupMetadata(groupId, true).catch(() => null)
    await conn.sendMessage(groupId, {
      text: monitorCard({
        ...payload,
        group: payload.group || metadata?.subject || groupId
      })
    })
  } catch (err) {
    logger.warn(`Monitor notify failed: ${err.message}`)
  }
}

export const handleParticipantGuard = async (conn, update) => {
  const { id, participants = [], action, author } = update
  if (!id) return
  const settings = getSettings(id)
  const names = participants.map((p) => (typeof p === 'string' ? p : p.id)).filter(Boolean)
  const actor = author || update.by || 'Group Admin'
  const metadata = await conn.getGroupMetadata(id, true).catch(() => null)
  const subject = metadata?.subject || id

  if (action === 'add' && settings.welcome) {
    for (const jid of names) {
      const custom = getCustom(id, 'welcome')
      const text = custom?.text
        ? renderText(custom.text, { user: mention(jid), name: mention(jid), group: subject, count: metadata?.participants?.length ?? '', desc: metadata?.desc || '' })
        : `Selamat datang ${mention(jid)}\nGrup: *${subject}*`
      if (custom?.image && fs.existsSync(custom.image)) {
        try {
          await conn.sendMessage(id, { image: fs.readFileSync(custom.image), caption: text, mentions: [jid] })
          continue
        } catch (err) {
          logger.warn(`Custom welcome image failed: ${err.message}`)
        }
      }
      try {
        const buffer = await buildWelcomeCard({
          conn,
          userJid: jid,
          userName: conn.getName ? conn.getName(jid) : displayNum(jid),
          groupName: subject,
          memberCount: metadata?.participants?.length ?? null,
          type: 'welcome'
        })
        await conn.sendMessage(id, { image: buffer, caption: text, mentions: [jid] })
      } catch (err) {
        logger.warn(`Welcome card failed: ${err.message}`)
        await conn.sendMessage(id, { text, mentions: [jid] }).catch(() => {})
      }
    }
  }

  if (action === 'remove' && settings.goodbye) {
    for (const jid of names) {
      const custom = getCustom(id, 'bye')
      const text = custom?.text
        ? renderText(custom.text, { user: mention(jid), name: mention(jid), group: subject, count: metadata?.participants?.length ?? '', desc: metadata?.desc || '' })
        : `Selamat tinggal ${mention(jid)}\nGrup: *${subject}*`
      if (custom?.image && fs.existsSync(custom.image)) {
        try {
          await conn.sendMessage(id, { image: fs.readFileSync(custom.image), caption: text, mentions: [jid] })
          continue
        } catch (err) {
          logger.warn(`Custom bye image failed: ${err.message}`)
        }
      }
      try {
        const buffer = await buildWelcomeCard({
          conn,
          userJid: jid,
          userName: conn.getName ? conn.getName(jid) : displayNum(jid),
          groupName: subject,
          memberCount: metadata?.participants?.length ?? null,
          type: 'goodbye'
        })
        await conn.sendMessage(id, { image: buffer, caption: text, mentions: [jid] })
      } catch (err) {
        logger.warn(`Goodbye card failed: ${err.message}`)
        await conn.sendMessage(id, { text, mentions: [jid] }).catch(() => {})
      }
    }
  }

  if (action === 'promote' && settings.antiPromote && conn.user) {
    const botDigits = digitsOf(conn.user.id)
    const filtered = names.filter((jid) => digitsOf(jid) !== botDigits && !config.ownerNumbers.includes(digitsOf(jid)))
    if (filtered.length && metadata) {
      const botAdmin = (metadata.participants || []).some((p) =>
        (digitsOf(p.id) === botDigits || digitsOf(p.lid) === botDigits) && (p.admin === 'admin' || p.admin === 'superadmin')
      )
      if (botAdmin) {
        await conn.groupParticipantsUpdate(id, filtered, 'demote').catch((err) => logger.warn(`Anti-promote failed: ${err.message}`))
        addLog(id, { action: 'ANTI PROMOTE', user: filtered.map(displayNum).join(', ') })
      }
    }
  }

  if (action === 'demote' && settings.antiDemote && conn.user) {
    const botDigits = digitsOf(conn.user.id)
    const filtered = names.filter((jid) => digitsOf(jid) !== botDigits)
    if (filtered.length) {
      await conn.groupParticipantsUpdate(id, filtered, 'promote').catch((err) => logger.warn(`Anti-demote failed: ${err.message}`))
      addLog(id, { action: 'ANTI DEMOTE', user: filtered.map(displayNum).join(', ') })
    }
  }

  const actionLabel = {
    add: 'MEMBER JOINED',
    remove: 'MEMBER REMOVED',
    promote: 'MEMBER PROMOTED',
    demote: 'MEMBER DEMOTED',
    leave: 'MEMBER LEFT'
  }[action] || String(action || '').toUpperCase()

  if (action === 'remove' || action === 'promote' || action === 'demote' || action === 'leave') {
    await notifyMonitor(conn, id, {
      action: actionLabel,
      user: names.map(displayNum).join(', '),
      group: subject,
      by: displayNum(actor) || 'Group Admin'
    })
    addLog(id, { action: actionLabel, user: names.map(displayNum).join(', '), detail: displayNum(actor) })
  }
}

export const handleGroupEditGuard = async (conn, updates = []) => {
  for (const update of updates) {
    const id = update?.id
    if (!id) continue
    const settings = getSettings(id)
    const parts = []
    if (update.subject) parts.push(`Nama: ${update.subject}`)
    if (update.desc) parts.push('Deskripsi diubah')
    if (update.announce != null) parts.push(`Announce: ${update.announce ? 'on' : 'off'}`)
    if (update.restrict != null) parts.push(`Edit info: ${update.restrict ? 'admin' : 'semua'}`)
    if (!parts.length) continue
    addLog(id, { action: 'GROUP EDIT', detail: parts.join(', ') })
    if (settings.antiGroupEdit || isMonitored(id) || settings.monitor) {
      await notifyMonitor(conn, id, {
        action: 'GROUP EDITED',
        extra: parts.join(' | '),
        by: displayNum(update.author) || 'Unknown'
      })
    }
  }
}

export const handleAntiDelete = async (conn, raw) => {
  try {
    const protoMsg = raw?.message?.protocolMessage
    if (!protoMsg || protoMsg.type !== 0) return
    const key = protoMsg.key
    if (!key?.remoteJid || !key?.id) return
    const chat = key.remoteJid
    if (!chat.endsWith('@g.us')) return
    const settings = getSettings(chat)
    if (!settings.antiDelete) return
    const original = await getMessage(key)
    if (!original) return
    const sender = key.participant || raw.key?.participant || chat
    addLog(chat, { action: 'DELETE', user: displayNum(sender) })
    await notifyMonitor(conn, chat, {
      action: 'MESSAGE DELETED',
      user: displayNum(sender),
      by: displayNum(raw.key?.participant || sender)
    })
    const text = original.conversation
      || original.extendedTextMessage?.text
      || original.imageMessage?.caption
      || original.videoMessage?.caption
      || '[media/non-teks]'
    await conn.sendMessage(chat, {
      text: `Pesan terhapus dari ${mention(sender)}:\n${String(text).slice(0, 1000)}`,
      mentions: [sender]
    }).catch(() => {})
  } catch (err) {
    logger.warn(`Anti-delete failed: ${err.message}`)
  }
}

export const handleAntiCall = async (conn, calls) => {
  for (const call of calls || []) {
    if (call.status !== 'offer') continue
    const from = call.from || call.chatId
    const settings = getSettings(from)
    if (!settings.antiCall && !config.antiCall.enabled) continue
    try {
      if (config.antiCall.reject) await conn.rejectCall(call.id, call.from)
      const count = recordCallHit(from)
      if (from) {
        await conn.sendMessage(from, { text: config.antiCall.message }).catch(() => {})
      }
      if (settings.antiSpamCall && count >= 3) {
        addLog(from || 'private', { action: 'SPAM CALL', user: displayNum(from), detail: String(count) })
      }
    } catch (err) {
      logger.warn(`Anti-call failed: ${err.message}`)
    }
  }
}

export default {
  enforceProtection,
  handleParticipantGuard,
  handleGroupEditGuard,
  handleAntiDelete,
  handleAntiCall,
  notifyMonitor
}
