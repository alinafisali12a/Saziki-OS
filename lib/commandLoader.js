import fetch from 'node-fetch'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import logger from './print.js'

const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'image/avif,image/webp,image/apng,image/*,video/*,audio/*,*/*;q=0.8'
}

const ADVANCED_KEYS = [
  'cards',
  'templateButtons',
  'nativeFlow',
  'optionText',
  'audioFooter',
  'offerText',
  'offerCode',
  'offerUrl',
  'sections',
  'widget'
]

const isHttpUrl = (value) => typeof value === 'string' && /^https?:\/\//i.test(value.trim())

const isDataUrl = (value) => typeof value === 'string' && value.startsWith('data:')

const isBinary = (value) =>
  Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer

const looksLikePath = (value) =>
  typeof value === 'string' &&
  !value.includes('\n') &&
  value.length < 4096 &&
  (value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    /\.(jpe?g|png|gif|webp|bmp|mp4|mov|mkv|webm|avi|mp3|ogg|opus|m4a|wav|aac)$/i.test(value))

const toBuffer = (value) => {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  return null
}

const fetchToBuffer = async (url) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30000)
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: FETCH_HEADERS,
      signal: controller.signal
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length) throw new Error('Empty media body')
    return buf
  } finally {
    clearTimeout(timer)
  }
}

const dataUrlToBuffer = (dataUrl) => {
  const comma = dataUrl.indexOf(',')
  if (comma === -1) throw new Error('Invalid data URL')
  const meta = dataUrl.slice(0, comma)
  const payload = dataUrl.slice(comma + 1)
  const isBase64 = /;base64/i.test(meta)
  return isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload))
}

export const resolveMedia = async (mediaInput) => {
  if (!mediaInput && mediaInput !== 0) return null
  const binary = toBuffer(mediaInput)
  if (binary) return binary
  if (mediaInput?.stream) return mediaInput

  let target = mediaInput
  if (target && typeof target === 'object') {
    if (isBinary(target)) return toBuffer(target)
    if (isBinary(target.data)) return toBuffer(target.data)
    if (target.buffer && isBinary(target.buffer)) return toBuffer(target.buffer)
    if (typeof target.url === 'string') target = target.url
  }

  if (typeof target !== 'string') return null
  const trimmed = target.trim()
  if (!trimmed) return null

  try {
    if (isHttpUrl(trimmed)) return await fetchToBuffer(trimmed)
    if (isDataUrl(trimmed)) return dataUrlToBuffer(trimmed)
    if (looksLikePath(trimmed) && existsSync(trimmed)) return await readFile(trimmed)
  } catch (err) {
    logger.warn(`Failed to resolve media: ${err.message}`)
    return null
  }
  return null
}

const asMediaSource = async (source) => {
  if (!source && source !== 0) return undefined
  if (isBinary(source)) return toBuffer(source)
  if (source?.stream) return source
  const resolved = await resolveMedia(source)
  return resolved || undefined
}

const normalizeButton = (btn, i = 0) => {
  if (!btn || typeof btn !== 'object') {
    return { text: String(btn || `Button ${i + 1}`), id: `btn_${i}` }
  }
  if (btn.name && (btn.buttonParamsJson || btn.paramsJson || btn.params)) {
    return btn
  }
  const text = btn.text || btn.displayText || btn.title || btn.buttonText || `Button ${i + 1}`
  const out = { text }
  if (btn.icon) out.icon = btn.icon
  if (btn.useWebview) out.useWebview = btn.useWebview
  if (btn.url) out.url = btn.url
  else if (btn.call) out.call = btn.call
  else if (btn.copy) out.copy = btn.copy
  else if (btn.sections) out.sections = btn.sections
  else out.id = btn.id || btn.buttonId || `btn_${i}`
  return out
}

export const nativeFlowToProto = (flowArray = []) =>
  (flowArray || []).map((btn, i) => normalizeButton(btn, i))

const cloneOfferFields = (content, target) => {
  if (content.offerText) target.offerText = content.offerText
  if (content.offerCode) target.offerCode = content.offerCode
  if (content.offerUrl) target.offerUrl = content.offerUrl
  if (content.offerExpiration != null) target.offerExpiration = content.offerExpiration
  if (content.optionText) target.optionText = content.optionText
  if (content.optionTitle) target.optionTitle = content.optionTitle
}

const normalizeCard = async (card, index) => {
  const out = {}
  if (card.title) out.title = card.title
  const caption = card.caption || card.body || card.text || ''
  if (caption) out.caption = caption
  if (card.footer) out.footer = card.footer
  if (card.businessOwnerJid) out.businessOwnerJid = card.businessOwnerJid
  if (card.product) out.product = card.product

  const image = await asMediaSource(card.image)
  const video = await asMediaSource(card.video)
  if (image) out.image = image
  else if (video) out.video = video

  const flow = card.nativeFlow || card.buttons
  if (Array.isArray(flow) && flow.length) {
    out.nativeFlow = nativeFlowToProto(flow)
  }
  cloneOfferFields(card, out)
  if (!out.title && !out.caption) out.caption = `Card ${index + 1}`
  return out
}

export const isAdvancedContent = (content) => {
  if (!content || typeof content !== 'object' || Buffer.isBuffer(content)) return false
  if (content.react || content.delete || content.edit || content.forward) return false
  if (content.aiRich || content.richResponse || content.poll || content.album) return false
  if (ADVANCED_KEYS.some((key) => content[key] != null && content[key] !== false)) return true
  return Array.isArray(content.buttons) && content.buttons.length > 0
}

export const processAdvancedMessage = async (_conn, content) => {
  if (!isAdvancedContent(content)) return null

  const payload = {}
  const text = content.text || content.body || ''
  const caption = content.caption || ''
  if (content.footer) payload.footer = content.footer
  if (content.title) payload.title = content.title
  if (content.mentions) payload.mentions = content.mentions
  if (content.widget) payload.widget = content.widget
  cloneOfferFields(content, payload)

  const image = await asMediaSource(content.image)
  const video = await asMediaSource(content.video)
  if (image) payload.image = image
  else if (video) payload.video = video

  if (content.mimetype) payload.mimetype = content.mimetype

  if (content.audioFooter) {
    const audio = await asMediaSource(content.audioFooter)
    if (audio) payload.audioFooter = audio
  }

  if (Array.isArray(content.cards) && content.cards.length) {
    payload.text = text || caption || ''
    payload.cards = []
    for (let i = 0; i < content.cards.length; i++) {
      payload.cards.push(await normalizeCard(content.cards[i], i))
    }
    return payload
  }

  if (Array.isArray(content.templateButtons) && content.templateButtons.length) {
    if (image || video) payload.caption = caption || text
    else payload.text = text || caption
    payload.templateButtons = content.templateButtons.map((btn, i) => normalizeButton(btn, i))
    return payload
  }

  if (Array.isArray(content.sections) && content.sections.length && !content.nativeFlow && !content.buttons) {
    if (image || video) payload.caption = caption || text
    else payload.text = text || caption
    payload.nativeFlow = [
      {
        text: content.buttonText || content.title || 'Select',
        sections: content.sections
      }
    ]
    return payload
  }

  const flow = content.nativeFlow || content.buttons
  if (Array.isArray(flow) && flow.length) {
    payload.nativeFlow = nativeFlowToProto(flow)
  }

  if (image || video) payload.caption = caption || text
  else payload.text = text || caption

  return payload
}

export const sendAdvancedMessage = async (conn, jid, content, options = {}) => {
  const payload = await processAdvancedMessage(conn, content)
  if (!payload) return null
  return conn.sendMessage(jid, payload, options)
}

export const buildInteractiveMessage = (content) => content

export const sendTemplateMessage = (content) => content

export const sendCarouselMessage = async (_conn, content) => processAdvancedMessage(null, content)

export default {
  resolveMedia,
  nativeFlowToProto,
  buildInteractiveMessage,
  sendTemplateMessage,
  sendCarouselMessage,
  processAdvancedMessage,
  isAdvancedContent,
  sendAdvancedMessage
}
