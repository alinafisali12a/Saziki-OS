import {
  downloadContentFromMessage,
  downloadMediaMessage as blDownloadMediaMessage,
  extractMessageContent,
  getContentType,
  jidNormalizedUser,
  isJidGroup,
  isJidBroadcast,
  isJidNewsletter,
  normalizeMessageContent,
  delay
} from '@hiroosy/baileys-lite'
import { Readable } from 'node:stream'
import { installExtras } from './simple-extras.js'
import logger from './print.js'
import { getStore, getMessage } from './store.js'
import { isAdvancedContent, sendAdvancedMessage } from './commandLoader.js'

const MEDIA_TYPES = new Set([
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage'
])

const unwrap = (message) => {
  try {
    return extractMessageContent(normalizeMessageContent(message)) || {}
  } catch {
    return message || {}
  }
}

const getMessageText = (content) => {
  if (!content) return ''
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedId ||
    content.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
    ''
  )
}

const parseJson = (value) => {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

const normalizeContent = (content, mtype) => {
  if (!content) return content
  if (mtype === 'buttonsResponseMessage') {
    return content.selectedButtonId || content.selectedDisplayText || ''
  }
  if (mtype === 'listResponseMessage') {
    const reply = content.singleSelectReply
    return reply?.selectedRowId || reply?.title || content.title || ''
  }
  if (mtype === 'templateButtonReplyMessage') {
    return content.selectedId || content.selectedDisplayText || ''
  }
  if (mtype === 'interactiveResponseMessage') {
    const params = parseJson(content.nativeFlowResponseMessage?.paramsJson)
    return params?.id || params?.description || content.nativeFlowResponseMessage?.name || ''
  }
  return content
}

const getQuote = async (conn, message) => {
  const content = unwrap(message.message)
  const type = getContentType(content)
  const context =
    content?.[type]?.contextInfo ||
    content?.extendedTextMessage?.contextInfo ||
    content?.imageMessage?.contextInfo ||
    content?.videoMessage?.contextInfo
  if (!context?.quotedMessage) return null
  const quoted = {
    key: {
      remoteJid: message.key.remoteJid,
      fromMe: false,
      id: context.stanzaId,
      participant: context.participant
    },
    message: context.quotedMessage,
    participant: context.participant,
    sender: context.participant
  }
  try {
    const full = await getMessage(quoted.key)
    if (full) quoted.message = full
  } catch {
    // keep partial quote
  }
  return quoted
}

const getMentions = (content) => {
  const type = getContentType(content)
  const context = content?.[type]?.contextInfo
  return context?.mentionedJid || []
}

const plainKey = (key = {}) => ({
  remoteJid: key.remoteJid || undefined,
  fromMe: Boolean(key.fromMe),
  id: key.id || undefined,
  participant: key.participant || undefined
})

const plainRaw = (raw, key) => ({
  key,
  message: raw?.message || {},
  pushName: raw?.pushName || '',
  messageTimestamp: raw?.messageTimestamp
})

export const serializeMessage = async (conn, raw, options = {}) => {
  const store = getStore()
  const key = plainKey(raw.key || {})
  const remoteJid = key.remoteJid || ''
  const isGroup = Boolean(isJidGroup(remoteJid))
  const isStatus = remoteJid === 'status@broadcast'
  const isNewsletter = Boolean(isJidNewsletter(remoteJid))
  const isBroadcast = Boolean(isJidBroadcast(remoteJid))

  const content = unwrap(raw.message)
  const mtype = getContentType(content) || 'unknown'
  const sender = isGroup
    ? (key.participant || raw.participant || '')
    : (key.fromMe ? jidNormalizedUser(conn.user?.id) : remoteJid)

  const normalizedSender = jidNormalizedUser(sender || '')
  const botNumber = jidNormalizedUser(conn.user?.id || '')
  const botLid = jidNormalizedUser(conn.user?.lid || '')
  const selfJids = new Set([botNumber, botLid].filter(Boolean))

  const safeRaw = plainRaw(raw, key)

  const m = {
    raw: safeRaw,
    key,
    id: key.id || '',
    chat: remoteJid,
    from: remoteJid,
    isGroup,
    isStatus,
    isNewsletter,
    isBroadcast,
    isPrivate: !isGroup && !isStatus && !isNewsletter,
    fromMe: Boolean(key.fromMe),
    sender: normalizedSender,
    participant: normalizedSender,
    pushName: raw.pushName || '',
    message: raw.message || {},
    msg: content,
    mtype,
    text: getMessageText(content),
    mentionedJid: getMentions(content),
    timestamp: Number(raw.messageTimestamp || 0),
    device: raw.device || 'unknown',
    quoted: null,
    body: '',
    command: '',
    args: [],
    prefix: '',
    isBaileys: false,
    senderIsOwner: false,
    senderIsAdmin: false,
    senderIsSuperAdmin: false,
    botIsAdmin: false,
    botIsSuperAdmin: false,
    isBot: false
  }

  m.body = m.text
  m.selectionId =
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.templateButtonReplyMessage?.selectedId ||
    (() => {
      const params = content.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson
      if (!params) return ''
      try {
        const parsed = parseJson(params)
        return String(parsed?.id ?? parsed?.selectedId ?? parsed?.rowId ?? '')
      } catch {
        return ''
      }
    })()
  m.isSelection = Boolean(m.selectionId)
  // Tapping a list row / button must behave like the user typed its id (e.g. ".apk 3"),
  // otherwise interactive replies reach the handler as raw JSON or empty text.
  if (m.selectionId) {
    m.text = m.selectionId
    m.body = m.selectionId
  }
  m.quoted = await getQuote(conn, safeRaw)
  if (m.quoted) {
    m.quoted.mtype = getContentType(unwrap(m.quoted.message)) || 'unknown'
    m.quoted.text = getMessageText(unwrap(m.quoted.message))
    m.quoted.download = (type = 'buffer') => downloadMedia(conn, m.quoted, type)
  }

  const senderCandidates = new Set(
    [
      normalizedSender,
      jidNormalizedUser(key.participantAlt || ''),
      jidNormalizedUser(key.participantUsername || '')
    ].filter(Boolean)
  )
  m.senderIsOwner = [...senderCandidates].some((jid) =>
    options.ownerNumbers?.includes(jid.replace(/[^0-9]/g, ''))
  )
  m.isBot = [...senderCandidates].some((jid) => selfJids.has(jid))

  if (isGroup && store?.groupMetadata?.[remoteJid]) {
    const metadata = store.groupMetadata[remoteJid]
    const participant = metadata.participants?.find((p) => {
      const ids = [jidNormalizedUser(p.id), jidNormalizedUser(p.lid || '')]
      return ids.some((id) => id && senderCandidates.has(id))
    })
    const bot = metadata.participants?.find((p) => {
      const ids = [jidNormalizedUser(p.id), jidNormalizedUser(p.lid || '')]
      return ids.some((id) => id && selfJids.has(id))
    })
    m.senderIsAdmin = Boolean(participant?.admin === 'admin' || participant?.admin === 'superadmin')
    m.senderIsSuperAdmin = Boolean(participant?.admin === 'superadmin')
    m.botIsAdmin = Boolean(bot?.admin === 'admin' || bot?.admin === 'superadmin')
    m.botIsSuperAdmin = Boolean(bot?.admin === 'superadmin')
    m.groupMetadata = metadata
  }

  attachHelpers(conn, m)
  return m
}

const MEDIA_KIND = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker'
}

const streamToBuffer = async (stream) => {
  if (Buffer.isBuffer(stream)) return stream
  if (stream instanceof Uint8Array) return Buffer.from(stream)
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

const downloadMedia = async (conn, target, type = 'buffer') => {
  try {
    const message = target?.message || target?.raw?.message || target
    const content = unwrap(message)
    const mtype = getContentType(content)
    const media = content?.[mtype]
    const kind = MEDIA_KIND[mtype]
    if (!media || !kind) return null
    const stream = await downloadContentFromMessage(media, kind)
    const buffer = await streamToBuffer(stream)
    if (type === 'stream') return Readable.from(buffer)
    return buffer
  } catch (err) {
    logger.warn(`Media download failed: ${err.message}`)
    return null
  }
}

const safeOptions = (m, options = {}) => {
  const out = { ...options }
  const q = out.quoted
  if (q && typeof q === 'object' && q.key) {
    out.quoted = { key: plainKey(q.key), message: q.message || q, pushName: q.pushName || '' }
  } else {
    out.quoted = m.raw
  }
  return out
}

const attachHelpers = (conn, m) => {
  const reply = (content, options = {}) =>
    send(conn, m.chat, content, safeOptions(m, options))

  m.reply = reply
  m.send = (jid, content, options) => send(conn, jid, content, safeOptions(m, options))
  m.download = (type = 'buffer') => downloadMedia(conn, m, type)
  m.react = (emoji) => conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } })
  m.edit = (text) => conn.sendMessage(m.chat, { text, edit: m.key })
  m.delete = () => conn.sendMessage(m.chat, { delete: m.key })
  m.forward = (jid) => conn.sendMessage(jid, { forward: m.raw })
  m.replyText = (text, options) => reply({ text }, options)
  m.replyImage = (image, caption, options) => reply({ image, caption }, options)
  m.replyVideo = (video, caption, options) => reply({ video, caption }, options)
  m.replyAudio = (audio, options) => reply({ audio, ptt: false }, options)
  m.replyDocument = (document, mimetype, fileName, options) =>
    reply({ document, mimetype, fileName }, options)
  m.replySticker = (sticker, options) => reply({ sticker }, options)

  m.replyButtons = (data, options) => reply(data, options)
  m.replyList = (data, options) => reply(data, options)
  m.replyCarousel = (data, options) => reply(data, options)

  m.replyTable = (title, headers, rows, options) => {
    const table = [headers || [], ...(rows || [])]
    return reply({ table, title: title || '' }, options)
  }
  m.replyCode = (code, extra = {}, options) =>
    reply({ code, language: extra.language || 'javascript', title: extra.title }, options)
  m.replyRich = (submessages, options) => reply({ richResponse: submessages }, options)
  m.replyMarkdown = (markdown, options) => reply({ text: markdown || '' }, options)
  m.replyMention = (text, mentions, options) => reply({ text, mentions }, options)
}

const normalizeOutgoing = (content) => {
  if (content == null) return content
  if (typeof content === 'string' || typeof content === 'number') return { text: String(content) }
  if (Buffer.isBuffer(content) || content instanceof Uint8Array) return { image: content }
  return content
}

export const send = async (conn, jid, content, options = {}) => {
  const payload = normalizeOutgoing(content)
  if (!payload) return await conn.sendMessage(jid, payload, options)

  try {
    if (
      isAdvancedContent(payload) ||
      payload.viewOnceMessage ||
      payload.interactiveMessage ||
      payload.templateMessage
    ) {
      const sent = await sendAdvancedMessage(conn, jid, payload, options)
      if (sent) return sent
    }

    return await conn.sendMessage(jid, payload, options)
  } catch (err) {
    logger.error(`Send failed to ${jid}: ${err.message}`)
    throw err
  }
}

export const sendText = (conn, jid, text, options) => send(conn, jid, { text }, options)

export const sendImage = (conn, jid, image, caption, options) =>
  send(conn, jid, { image, caption }, options)

export const sendVideo = (conn, jid, video, caption, options) =>
  send(conn, jid, { video, caption }, options)

export const sendDocument = (conn, jid, document, mimetype, fileName, options) =>
  send(conn, jid, { document, mimetype, fileName }, options)

export const sendSticker = (conn, jid, sticker, options) =>
  send(conn, jid, { sticker }, options)

export const sendListMessage = (conn, jid, data, options) => send(conn, jid, data, options)
export const sendCarousel = (conn, jid, data, options) => send(conn, jid, data, options)

// sendStickerPack is now installed by installExtras(conn) (real WhatsApp sticker-pack upload).
export const sendStickerPack = (conn, jid, data, quoted) => conn.sendStickerPack(jid, data, quoted)

export const decorateConn = (conn) => {
  conn.sendText = (jid, text, options) => sendText(conn, jid, text, options)
  conn.sendImage = (jid, image, caption, options) => sendImage(conn, jid, image, caption, options)
  conn.sendVideo = (jid, video, caption, options) => sendVideo(conn, jid, video, caption, options)
  conn.sendDocument = (jid, document, mimetype, fileName, options) =>
    sendDocument(conn, jid, document, mimetype, fileName, options)
  conn.sendSticker = (jid, sticker, options) => sendSticker(conn, jid, sticker, options)
  conn.sendList = (jid, data, options) => sendListMessage(conn, jid, data, options)
  conn.sendCarousel = (jid, data, options) => sendCarousel(conn, jid, data, options)
  conn.sendButtons = (jid, data, options) => send(conn, jid, data, options)


  conn.sendTable = (jid, title, headers, rows, quoted, options) =>
    conn.sendMessage(
      jid,
      { table: [headers || [], ...(rows || [])], title: title || '' },
      { ...(options || {}), quoted }
    )
  conn.sendCodeBlock = (jid, code, quoted, options) =>
    conn.sendMessage(jid, { code, language: options?.language || 'javascript' }, { ...(options || {}), quoted })
  conn.sendRichMessage = (jid, submessages, quoted, options) =>
    conn.sendMessage(jid, { richResponse: submessages }, { ...(options || {}), quoted })
  conn.getGroupMetadata = async (jid, force = false) => {
    const store = getStore()
    if (!force && store?.groupMetadata?.[jid]) return store.groupMetadata[jid]
    try {
      const metadata = await conn.groupMetadata(jid)
      if (store) {
        store.groupMetadata = store.groupMetadata || {}
        store.groupMetadata[jid] = metadata
      }
      return metadata
    } catch (err) {
      logger.warn(`Failed to fetch group metadata ${jid}: ${err.message}`)
      return store?.groupMetadata?.[jid] || null
    }
  }
  conn.getName = (jid) => {
    const store = getStore()
    const normalized = jidNormalizedUser(jid)
    return (
      store?.contacts?.[jid]?.name ||
      store?.contacts?.[normalized]?.notify ||
      store?.contacts?.[normalized]?.name ||
      normalized.split('@')[0]
    )
  }
  // baileys-lite 0.5.x no longer puts downloadMediaMessage on the socket: keep the old conn.downloadMediaMessage(message) working
  if (typeof conn.downloadMediaMessage !== 'function') {
    conn.downloadMediaMessage = (message, type = 'buffer', options = {}) =>
      blDownloadMediaMessage(message?.message ? message : { key: message?.key || {}, message }, type, options, { logger, reuploadRequest: conn.updateMediaMessage })
  }
  conn.delay = delay
  conn.serializeMessage = (raw, options) => serializeMessage(conn, raw, options)
  installExtras(conn)
  return conn
}

export const isMediaType = (type) => MEDIA_TYPES.has(type)

export default {
  serializeMessage,
  decorateConn,
  send,
  sendText,
  sendImage,
  sendVideo,
  sendDocument,
  sendSticker,
  sendStickerPack, // 🔴 تصدير الدالة
  sendListMessage,
  sendCarousel,
  isMediaType
}