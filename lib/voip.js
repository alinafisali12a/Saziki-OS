import { existsSync, mkdirSync, writeFileSync } from 'fs'
import path from 'path'
// Saziki uses the bundled voip package (it has the video engine and uses the system ffmpeg);
// the one shipped inside @hiroosy/baileys-lite 0.5.x is audio only. See lib/packages/voip/NOTICE.txt
import Voip from './packages/voip/index.js'
import config from '../config.js'
import logger from './print.js'

export const VIDEO_EXTENSIONS = /\.(mp4|mov|webm|mkv|avi|m4v|3gp)(\?|#|$)/i
export const AUDIO_EXTENSIONS = /\.(mp3|ogg|opus|wav|m4a|aac|flac|weba)(\?|#|$)/i
export const VIDEO_RESOLUTIONS = ['240p', '360p', '480p', '720p', '1080p']

let voip = null
let boundConn = null

const ensureTmp = () => {
  const dir = config.tempFolder || './tmp'
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

const isSilence = (value) => {
  if (value == null) return true
  return typeof value === 'string' && value.trim().toLowerCase() === 'silence'
}

export const isVideoSource = (source) => {
  if (isSilence(source)) return false
  if (typeof source === 'object') return Boolean(source?.video)
  return VIDEO_EXTENSIONS.test(String(source))
}

export const hasVideoMedia = (media) => {
  if (Array.isArray(media)) return media.some((item) => hasVideoMedia(item))
  return isVideoSource(media)
}

export const coerceCallMedia = (media, { forceVideo = false } = {}) => {
  const wrapOne = (item) => {
    if (isSilence(item)) return 'silence'
    if (typeof item === 'object') {
      if (item.video) return { video: item.video, ...(item.autoAdvance ? { autoAdvance: true } : {}) }
      if (item.audio) {
        if (forceVideo && !AUDIO_EXTENSIONS.test(String(item.audio))) return { video: item.audio }
        return { audio: item.audio }
      }
      return item
    }
    const source = String(item).trim()
    if (!source) return source
    if (VIDEO_EXTENSIONS.test(source)) return { video: source }
    if (AUDIO_EXTENSIONS.test(source)) return { audio: source }
    if (forceVideo) return { video: source }
    return source
  }

  if (Array.isArray(media)) {
    const items = media.map(wrapOne).filter((item) => item !== '' && item != null)
    if (!items.length) return 'silence'
    return items.length === 1 ? items[0] : items
  }
  return wrapOne(media)
}

export const saveVideoBuffer = (buffer, ext = '.mp4') => {
  if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) {
    throw new Error('𝗘𝗺𝗽𝘁𝘆 𝘃𝗶𝗱𝗲𝗼 𝗯𝘂𝗳𝗳𝗲𝗿.')
  }
  const filePath = path.join(ensureTmp(), `voip_video_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`)
  writeFileSync(filePath, buffer)
  return filePath
}

export const formatVoipError = (err) => {
  const message = err?.message || String(err || 'unknown')
  const packed = (() => {
    try {
      return JSON.stringify(err)
    } catch {
      return message
    }
  })()
  const code =
    err?.error ||
    err?.data?.error ||
    err?.output?.payload?.error ||
    err?.output?.statusCode
  const is439 =
    String(code) === '439' ||
    /\b439\b/.test(message) ||
    /\b439\b/.test(packed) ||
    /ack.*error["']:\s*["']?439/i.test(packed)

  if (is439) {
    return '𝗖𝗮𝗹𝗹 𝗿𝗲𝗷𝗲𝗰𝘁𝗲𝗱 𝗯𝘆 𝗽𝗹𝗮𝘁𝗳𝗼𝗿𝗺 (𝗲𝗿𝗿𝗼𝗿 𝟰𝟯𝟵). 𝗪𝗵𝗮𝘁𝘀𝗔𝗽𝗽 𝗯𝗹𝗼𝗰𝗸𝗲𝗱 𝘂𝗻𝗼𝗳𝗳𝗶𝗰𝗶𝗮𝗹 𝗰𝗮𝗹𝗹/𝗺𝗲𝗱𝗶𝗮 𝘀𝗲𝘀𝘀𝗶𝗼𝗻 𝗼𝗻 𝘁𝗵𝗶𝘀 𝗮𝗰𝗰𝗼𝘂𝗻𝘁. 𝗕𝗼𝘁 𝘄𝗶𝗹𝗹 𝗻𝗼𝘁 𝗰𝗿𝗮𝘀𝗵; 𝗽𝗹𝗲𝗮𝘀𝗲 𝘁𝗿𝘆 𝗮𝗴𝗮𝗶𝗻 𝗹𝗮𝘁𝗲𝗿.'
  }
  if (/ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(message)) {
    return `𝗖𝗮𝗹𝗹 𝗰𝗼𝗻𝗻𝗲𝗰𝘁𝗶𝗼𝗻 𝗱𝗶𝘀𝗰𝗼𝗻𝗻𝗲𝗰𝘁𝗲𝗱: ${message}`
  }
  if (/Maximum concurrent calls/i.test(message)) {
    return '𝗔𝗻𝗼𝘁𝗵𝗲𝗿 𝗰𝗮𝗹𝗹 𝗶𝘀 𝗮𝗹𝗿𝗲𝗮𝗱𝘆 𝗮𝗰𝘁𝗶𝘃𝗲. 𝗘𝗻𝗱 𝗶𝘁 𝗳𝗶𝗿𝘀𝘁 𝘄𝗶𝘁𝗵 .voipend'
  }
  return `𝗖𝗮𝗹𝗹 𝗳𝗮𝗶𝗹𝗲𝗱: ${message}`
}

export const getVoip = () => voip

/** voip.incoming() is a method (it used to be read as a property). Always returns an array. */
export const incomingCalls = (v = voip) => {
  if (!v) return []
  try {
    const list = typeof v.incoming === 'function' ? v.incoming() : v.incoming
    // the engine reports { id, from, ... }, the plugins read callId / jid / peerJid
    return (Array.isArray(list) ? list : []).map((i) => ({ ...i, callId: i.callId ?? i.id, jid: i.jid ?? i.from, peerJid: i.peerJid ?? i.jid ?? i.from }))
  } catch {
    return []
  }
}

export const getBoundConn = () => boundConn

export const bindVoip = (conn) => {
  if (!conn) return null
  if (voip && boundConn === conn) return voip
  if (voip) {
    voip.end(true).catch(() => {})
  }
  voip = new Voip(conn, {
    ffprobePath: 'ffprobe',
    voipLogLevel: 'warn',
    tmpDir: ensureTmp(),
    maxConcurrentCalls: 1
  })
  boundConn = conn
  logger.info('VoIP bound to socket')
  return voip
}

export const startVoipListen = async () => {
  if (!voip) return null
  try {
    await voip.listen()
    return voip
  } catch (err) {
    logger.warn(`VoIP listen failed: ${err.message}`)
    return null
  }
}

export const unbindVoip = async () => {
  if (!voip) {
    boundConn = null
    return
  }
  try {
    await voip.end(false)
  } catch {
    // ignore hangup failures during teardown
  }
  try {
    await voip.end(true)
  } catch {
    // ignore
  }
  voip = null
  boundConn = null
  logger.info('VoIP unbound')
}

export const requireVoip = () => {
  if (!voip) {
    throw new Error('𝗩𝗼𝗜𝗣 𝗻𝗼𝘁 𝗰𝗼𝗻𝗻𝗲𝗰𝘁𝗲𝗱. 𝗪𝗮𝗶𝘁 𝗳𝗼𝗿 𝘁𝗵𝗲 𝗯𝗼𝘁 𝘁𝗼 𝗴𝗼 𝗼𝗻𝗹𝗶𝗻𝗲 𝗮𝗻𝗱 𝘁𝗿𝘆 𝗮𝗴𝗮𝗶𝗻.')
  }
  return voip
}

export const listCalls = () => {
  if (!voip) return []
  return voip.calls || []
}

const digitsOf = (value) => String(value || '').replace(/\D/g, '')

export const findCalls = (target) => {
  const calls = listCalls()
  if (!target) return calls
  const raw = String(target)
  const digits = digitsOf(raw)
  return calls.filter((call) => {
    if (call.callId && String(call.callId) === raw) return true
    const callDigits = digitsOf(call.target)
    return digits && callDigits && callDigits === digits
  })
}

export const hangupCalls = async (target) => {
  const selected = findCalls(target)
  await Promise.all(selected.map((call) => call.hangup().catch(() => {})))
  return selected.length
}

export const attachCallEvents = (call, { conn, chat } = {}) => {
  if (!call) return call
  const say = async (text) => {
    if (!conn || !chat || !text) return
    try {
      await conn.sendMessage(chat, { text })
    } catch (err) {
      logger.warn(`VoIP notify failed: ${err.message}`)
    }
  }

  call.on('ringing', () => {
    say('𝗖𝗮𝗹𝗹 𝗶𝘀 𝗿𝗶𝗻𝗴𝗶𝗻𝗴...').catch(() => {})
  })
  call.on('connected', () => {
    say('𝗖𝗮𝗹𝗹 𝗰𝗼𝗻𝗻𝗲𝗰𝘁𝗲𝗱.').catch(() => {})
  })
  call.on('item', (item) => {
    if (item?.kind === 'video') {
      logger.info(`VoIP video item ${item.index}: ${item.source}`)
    }
  })
  call.on('ended', (reason) => {
    const extra = reason && reason !== 'ended' ? `: ${reason}` : '.'
    say(`𝗖𝗮𝗹𝗹 𝗲𝗻𝗱𝗲𝗱${extra}`).catch(() => {})
  })
  call.on('error', (err) => {
    logger.warn(`VoIP call error: ${err?.message || err}`)
    say(formatVoipError(err)).catch(() => {})
  })
  call.on('downgraded', () => {
    say('𝗩𝗶𝗱𝗲𝗼 𝗱𝗼𝘄𝗻𝗴𝗿𝗮𝗱𝗲𝗱 𝘁𝗼 𝗮𝘂𝗱𝗶𝗼 (𝗽𝗲𝗲𝗿 𝘁𝘂𝗿𝗻𝗲𝗱 𝗼𝗳𝗳 𝗰𝗮𝗺𝗲𝗿𝗮).').catch(() => {})
  })

  return call
}

export default {
  bindVoip,
  unbindVoip,
  startVoipListen,
  getVoip,
  incomingCalls,
  requireVoip,
  listCalls,
  findCalls,
  hangupCalls,
  attachCallEvents,
  formatVoipError,
  coerceCallMedia,
  hasVideoMedia,
  isVideoSource,
  saveVideoBuffer,
  VIDEO_RESOLUTIONS
}