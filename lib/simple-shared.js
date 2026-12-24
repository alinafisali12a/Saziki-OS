import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Readable } from 'node:stream'
import * as BL from '@hiroosy/baileys-lite'
import { getStore as _getStore } from './store.js'
export const getStore = _getStore
export const COUNTRY_CALLING_CODES = [
    '211','212','213','216','218','220','221','222','223','224','225','226','227','228','229',
    '230','231','232','233','234','235','236','237','238','239','240','241','242','243','244',
    '245','246','247','248','249','250','251','252','253','254','255','256','257','258','260',
    '261','262','263','264','265','266','267','268','269','290','291','297','298','299',
    '350','351','352','353','354','355','356','357','358','359','370','371','372','373','374',
    '375','376','377','378','380','381','382','383','385','386','387','389',
    '420','421','423','500','501','502','503','504','505','506','507','508','509',
    '590','591','592','593','594','595','596','597','598','599',
    '670','672','673','674','675','676','677','678','679','680','681','682','683','685','686',
    '687','688','689','690','691','692',
    '850','852','853','855','856','880','886','960','961','962','963','964','965','966','967',
    '968','970','971','972','973','974','975','976','977','992','993','994','995','996','998',
    '20','27','30','31','32','33','34','36','39','40','41','43','44','45','46','47','48','49',
    '51','52','53','54','55','56','57','58','60','61','62','63','64','65','66','81','82','84',
    '86','90','91','92','93','94','95','98',
    '1','7'
].sort((a, b) => b.length - a.length)
function groupDigits(digits) {
    const groups = []
    for (let i = 0; i < digits.length; i += 4) groups.push(digits.slice(i, i + 4))
    return groups.join('-')
}
export function formatIntlNumber(number) {
    const digits = String(number).replace(/\D/g, '')
    if (!digits) return '+' + number
    const code = COUNTRY_CALLING_CODES.find(c => digits.startsWith(c))
    const subscriber = code ? digits.slice(code.length) : ''
    if (!code || subscriber.length < 4) return '+' + digits
    return `+${code} ${groupDigits(subscriber)}`
}
export function nullish(args) { return !(args !== null && args !== undefined) }
//  sendFile, sendContact, sendLocation, sendUrlPreview, sendProduct,
//  cMod, copyNForward, downloadM, sendStickerPack, protoType ...)
// ════════════════════════════════════════════════════════════════════
export const execFileAsync = promisify(execFile)
export const FFMPEG_PATH = process.env.FFMPEG_PATH || (fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg')

// Temp folder on the real disk (fixes ENOSPC for big files: Baileys encrypts uploads in os.tmpdir()).
const TMP_DIR = path.join(process.cwd(), 'tmp')
export const getTmpDir = () => {
  try { fs.mkdirSync(TMP_DIR, { recursive: true }) } catch {}
  return TMP_DIR
}
getTmpDir()
process.env.TMPDIR = TMP_DIR
process.env.TMP = TMP_DIR
process.env.TEMP = TMP_DIR

// Everything we need from Baileys, read defensively (a missing export never crashes at import time)
export const {
  jidNormalizedUser,
  getContentType,
  downloadContentFromMessage,
  extractMessageContent,
  proto,
  jidDecode,
  areJidsSameUser,
  generateForwardMessageContent,
  generateWAMessageFromContent,
  prepareWAMessageMedia,
  encryptedStream,
  getBinaryNodeChild,
  S_WHATSAPP_NET,
  generateMessageIDV2,
  generateWAMessageContent
} = BL

export const fileTypeFromBuffer = async (buffer) => {
  try {
    const mod = await import('file-type')
    return await mod.fileTypeFromBuffer(buffer)
  } catch {
    // tiny magic-byte fallback
    const h = buffer.subarray(0, 12)
    const hex = h.toString('hex')
    if (hex.startsWith('89504e47')) return { mime: 'image/png', ext: 'png' }
    if (hex.startsWith('ffd8ff')) return { mime: 'image/jpeg', ext: 'jpg' }
    if (hex.startsWith('47494638')) return { mime: 'image/gif', ext: 'gif' }
    if (h.subarray(0, 4).toString() === 'RIFF' && h.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', ext: 'webp' }
    if (h.subarray(4, 8).toString() === 'ftyp') return { mime: 'video/mp4', ext: 'mp4' }
    if (hex.startsWith('1a45dfa3')) return { mime: 'video/webm', ext: 'webm' }
    if (h.subarray(0, 4).toString() === 'OggS') return { mime: 'audio/ogg', ext: 'ogg' }
    if (hex.startsWith('494433') || hex.startsWith('fffb')) return { mime: 'audio/mpeg', ext: 'mp3' }
    if (h.subarray(0, 4).toString() === '%PDF') return { mime: 'application/pdf', ext: 'pdf' }
    return undefined
  }
}

// Image helper (replacement for hiro/canvas "jimp"): uses `sharp`, falls back to `jimp`.
const loadImageLib = async () => {
  try { return { kind: 'sharp', lib: (await import('sharp')).default } } catch {}
  try { const m = await import('jimp'); return { kind: 'jimp', lib: m.Jimp || m.default } } catch {}
  return null
}
export const jimp = {
  async resize(buffer, width, height, opts = {}) {
    const img = await loadImageLib()
    if (!img) return buffer
    const out = opts.out || 'png'
    if (img.kind === 'sharp') {
      return await img.lib(buffer)
        .resize(width, height, { fit: opts.fit || 'inside', position: opts.position, background: opts.background })
        .toFormat(out === 'jpg' ? 'jpeg' : out).toBuffer()
    }
    const j = await img.lib.read(buffer)
    j.resize ? j.resize({ w: width, h: height }) : null
    return await j.getBuffer(out === 'jpeg' || out === 'jpg' ? 'image/jpeg' : 'image/png')
  },
  async extract(buffer, { left, top, width, height }, out = 'jpeg') {
    const img = await loadImageLib()
    if (!img || img.kind !== 'sharp') return buffer
    return await img.lib(buffer).extract({ left, top, width, height }).toFormat(out).toBuffer()
  },
  async metadata(buffer) {
    const img = await loadImageLib()
    if (!img || img.kind !== 'sharp') throw new Error('image library not installed')
    return await img.lib(buffer).metadata()
  },
  async read(source) {
    const buffer = Buffer.isBuffer(source) ? source : fs.readFileSync(source)
    const img = await loadImageLib()
    if (!img || img.kind !== 'sharp') throw new Error('sharp is required for this feature')
    const meta = await img.lib(buffer).metadata()
    return {
      width: meta.width,
      height: meta.height,
      getBuffer: async (mime = 'image/png') => await img.lib(buffer).toFormat(mime.split('/')[1] === 'jpg' ? 'jpeg' : mime.split('/')[1]).toBuffer()
    }
  },
  create(width, height, color = 0x00000000) {
    return {
      getBuffer: async (mime = 'image/png') => {
        const img = await loadImageLib()
        if (!img || img.kind !== 'sharp') throw new Error('sharp is required for this feature')
        return await img.lib({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: (color & 0xff) / 255 } } })
          .toFormat(mime.split('/')[1]).toBuffer()
      }
    }
  }
}

// zip helper for sticker packs (needs the optional `jszip` package)
export class JSZip {
  constructor() { this.files = {} }
  file(name, data) { this.files[name] = data }
  async generateAsync(opts = {}) {
    let Z
    try { Z = (await import('jszip')).default } catch { throw new Error('Install "jszip" to use sendStickerPack') }
    const zip = new Z()
    for (const [name, data] of Object.entries(this.files)) zip.file(name, data)
    return await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE', ...opts })
  }
  async toBuffer() { return this.generateAsync() }
}

export const toReadable = (buf) => Readable.from(buf)
export const pickHidden = () => ({})
export const omitHidden = (value) => {
  if (!value || typeof value !== 'object') return value
  const { onlyShowTo, dontShowTo, ...rest } = value
  return rest
}

// ---- file helpers (Buffer based, no extra dependencies) ----
const isReadableStream = (v) => v && typeof v.pipe === 'function'
const streamToBuf = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}
export const getFileImpl = async (PATH, saveToFile = false) => {
  let res
  let filename
  let buffer
  if (Buffer.isBuffer(PATH)) buffer = PATH
  else if (PATH instanceof Uint8Array) buffer = Buffer.from(PATH)
  else if (isReadableStream(PATH)) buffer = await streamToBuf(PATH)
  else if (PATH instanceof ArrayBuffer) buffer = Buffer.from(PATH)
  else if (typeof PATH === 'string' && /^data:.*?\/.*?;base64,/i.test(PATH)) buffer = Buffer.from(PATH.split(',')[1], 'base64')
  else if (typeof PATH === 'string' && /^https?:\/\//.test(PATH)) {
    res = await fetch(PATH)
    if (!res.ok) throw new Error(`Failed to fetch ${PATH}: ${res.status} ${res.statusText}`)
    buffer = Buffer.from(await res.arrayBuffer())
  } else if (typeof PATH === 'string' && fs.existsSync(PATH)) {
    filename = PATH
    buffer = await fs.promises.readFile(PATH)
  } else buffer = Buffer.alloc(0)
  const type = (await fileTypeFromBuffer(buffer)) || { mime: 'application/octet-stream', ext: 'bin' }
  if (saveToFile && !filename) {
    filename = path.join(getTmpDir(), `${Date.now()}.${type.ext}`)
    await fs.promises.writeFile(filename, buffer)
  }
  return {
    res,
    filename,
    mime: type.mime,
    ext: type.ext,
    data: buffer,
    size: buffer.length,
    async toBuffer() { return buffer },
    async clear() { if (filename && saveToFile) await fs.promises.unlink(filename).catch(() => {}) }
  }
}

export const sendFileImpl = (conn) => async (jid, source, filename = '', caption = '', quoted, ptt = false, options = {}) => {
  const file = await conn.getFile(source)
  const opts = { ...options }
  let mtype
  let mimetype = opts.mimetype || file.mime
  let data = file.data
  if (/webp/.test(file.mime) || (/image/.test(file.mime) && opts.asSticker)) mtype = 'sticker'
  else if (/image/.test(file.mime) || (/webp/.test(file.mime) && opts.asImage)) mtype = 'image'
  else if (/video/.test(file.mime)) mtype = 'video'
  else if (/audio/.test(file.mime)) {
    mtype = 'audio'
    if (ptt) {
      // voice note: convert to Ogg/Opus with ffmpeg
      const input = path.join(getTmpDir(), `in_${Date.now()}.${file.ext}`)
      const output = path.join(getTmpDir(), `out_${Date.now()}.ogg`)
      try {
        await fs.promises.writeFile(input, data)
        await execFileAsync(FFMPEG_PATH, ['-y', '-i', input, '-vn', '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg', output])
        data = await fs.promises.readFile(output)
        mimetype = 'audio/ogg; codecs=opus'
      } finally {
        fs.promises.unlink(input).catch(() => {})
        fs.promises.unlink(output).catch(() => {})
      }
    }
  } else mtype = 'document'
  if (opts.asDocument) mtype = 'document'
  for (const k of ['asSticker', 'asLocation', 'asVideo', 'asDocument', 'asImage']) delete opts[k]
  const message = { ...opts, caption, ptt, [mtype]: data, mimetype, fileName: filename || '' }
  const sendOpts = { ...(quoted?.key ? { quoted } : {}), ...opts }
  try {
    return await conn.sendMessage(jid, message, sendOpts)
  } finally {
    file.clear()
  }
}

