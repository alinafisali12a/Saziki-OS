// plugins/vault.js
// Saziki Vault: store WhatsApp media in a private Telegram channel and get it back by code.
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import axios from 'axios'

const MB = 1024 * 1024
const STORE_PATH = process.env.VAULT_STORE || path.join(process.cwd(), 'database', 'vault.json')
// Telegram Bot API: upload up to 50 MB, but getFile download only up to 20 MB.
// Files are split into 18 MB parts so every part can be downloaded back.
const CHUNK_BYTES = 18 * MB

function num(v, d) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : d
}

const LIM = {
  maxFileBytes: num(process.env.VAULT_MAX_FILE_MB, 100) * MB,
  maxFiles: num(process.env.VAULT_MAX_FILES, 200),
  maxUserBytes: num(process.env.VAULT_MAX_USER_MB, 1000) * MB,
  pageSize: 10,
  gateSize: 2,
  nameMax: 60
}

const MAIN = ['vault', 'cloud', 'tgstore']
const DIRECT = { save: 'save', myfiles: 'list', getfile: 'get', delfile: 'del' }
const SUB_GROUPS = {
  save: ['save', 'add', 'upload', 'put', 'store'],
  list: ['list', 'ls', 'files', 'my', 'all'],
  get: ['get', 'send', 'fetch', 'take', 'dl', 'download'],
  info: ['info', 'details', 'show'],
  rename: ['rename', 'name', 'mv'],
  del: ['del', 'delete', 'rm', 'remove'],
  share: ['share', 'public'],
  unshare: ['unshare', 'private', 'hide'],
  find: ['find', 'search', 's'],
  stats: ['stats', 'usage', 'quota'],
  help: ['help', 'h', '?'],
  status: ['status', 'check'],
  detect: ['detect'],
  setchannel: ['setchannel', 'channel'],
  backup: ['backup'],
  restore: ['restore']
}
const SUBS = {}
Object.keys(SUB_GROUPS).forEach(function (k) {
  SUB_GROUPS[k].forEach(function (a) { SUBS[a] = k })
})

const KIND_FILTER = {
  image: ['image', 'images', 'img', 'photo', 'photos', 'pic', 'pics'],
  video: ['video', 'videos', 'vid', 'clip', 'clips'],
  audio: ['audio', 'audios', 'aud', 'voice', 'music', 'mp3'],
  document: ['doc', 'docs', 'document', 'documents', 'file'],
  sticker: ['sticker', 'stickers'],
  shared: ['shared', 'public']
}

const MEDIA_KEYS = [
  ['imageMessage', 'image'],
  ['videoMessage', 'video'],
  ['ptvMessage', 'video'],
  ['audioMessage', 'audio'],
  ['stickerMessage', 'sticker'],
  ['documentMessage', 'document']
]
const CODE_PREFIX = { image: 'IMG', video: 'VID', audio: 'AUD', sticker: 'STK', document: 'DOC' }
const CODE_ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav',
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/json': 'json', 'text/plain': 'txt'
}
const KIND_MIME = {
  image: 'image/jpeg', video: 'video/mp4', audio: 'audio/ogg',
  sticker: 'image/webp', document: 'application/octet-stream'
}
const KIND_EXT = { image: 'jpg', video: 'mp4', audio: 'ogg', sticker: 'webp', document: 'bin' }

const busy = new Set()

// ---------- small helpers ----------

function bold(s) {
  let o = ''
  for (const ch of String(s)) {
    const c = ch.charCodeAt(0)
    if (c >= 65 && c <= 90) o += String.fromCodePoint(0x1D5D4 + c - 65)
    else if (c >= 97 && c <= 122) o += String.fromCodePoint(0x1D5EE + c - 97)
    else if (c >= 48 && c <= 57) o += String.fromCodePoint(0x1D7EC + c - 48)
    else o += ch
  }
  return o
}
const HEAD = '⌘ *' + bold('SAZIKI VAULT') + '* ⌘'
function sec(t) { return '✦ *' + bold(t) + '*' }
function okMsg(t) { return '〘 ✓ 〙 *' + t + '*' }
function errMsg(t) { return '〘 ✕ 〙 *' + t + '*' }
function warnMsg(t) { return '〘 ⚠ 〙 *' + t + '*' }
function hint(t) { return '▷ _' + t + '_' }
function fmtSize(n) {
  n = Number(n) || 0
  if (n < 1024) return n + ' B'
  if (n < MB) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * MB) return (n / MB).toFixed(1) + ' MB'
  return (n / (1024 * MB)).toFixed(2) + ' GB'
}
function fmtDate(ts) {
  try { return new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' } catch (err) { return '-' }
}
function bar(frac, len) {
  len = len || 10
  const f = Math.max(0, Math.min(1, frac))
  const n = Math.round(f * len)
  return '▰'.repeat(n) + '▱'.repeat(len - n)
}
function trunc(s, n) {
  s = String(s || '')
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }
function errText(err) { return String((err && err.message) || err || 'Unknown error') }
function cleanName(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIM.nameMax)
}
function pad3(n) { return String(n).padStart(3, '0') }

function userKey(jid) {
  const s = String(jid || '')
  const digits = s.split('@')[0].split(':')[0].replace(/\D/g, '')
  if (!digits) return ''
  return s.indexOf('@lid') !== -1 ? 'lid:' + digits : digits
}

function parseCode(s) {
  const t = String(s || '').trim().toUpperCase().replace(/[`*_]/g, '')
  const mm = /^(IMG|VID|AUD|STK|DOC|FIL)-?([A-HJ-NP-Z2-9]{5})$/.exec(t)
  return mm ? mm[1] + '-' + mm[2] : ''
}

function genCode(kind, files) {
  const prefix = CODE_PREFIX[kind] || 'FIL'
  for (;;) {
    const b = crypto.randomBytes(5)
    let s = ''
    for (let i = 0; i < 5; i++) s += CODE_ALPHA[b[i] % CODE_ALPHA.length]
    const code = prefix + '-' + s
    if (!files[code]) return code
  }
}

function makeGate(limit) {
  let active = 0
  const waiters = []
  return async function run(fn) {
    while (active >= limit) {
      await new Promise(function (r) { waiters.push(r) })
    }
    active++
    try { return await fn() } finally {
      active--
      const next = waiters.shift()
      if (next) next()
    }
  }
}
const gate = makeGate(LIM.gateSize)

function quotedOpt(m) {
  return (m && m.raw && m.raw.key) ? { quoted: m.raw } : {}
}

// ---------- state / persistence ----------

function writeAtomic(st) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true })
  const tmp = STORE_PATH + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(st.data))
  fs.renameSync(tmp, STORE_PATH)
  st.dirty = false
}
function flushSync() {
  const st = global.vaultState
  if (!st || !st.dirty) return
  try { writeAtomic(st) } catch (err) {}
}
function touch(st) {
  st.dirty = true
  if (st.timer) return
  st.timer = setTimeout(function () {
    st.timer = null
    try { writeAtomic(st) } catch (err) {}
  }, 600)
  if (st.timer.unref) st.timer.unref()
}
function getState() {
  if (global.vaultState) return global.vaultState
  const st = { data: { version: 1, settings: {}, files: {} }, timer: null, dirty: false }
  try {
    if (fs.existsSync(STORE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'))
      if (raw && typeof raw === 'object') {
        st.data.settings = raw.settings || {}
        st.data.files = raw.files || {}
      }
    }
  } catch (err) {
    try { fs.copyFileSync(STORE_PATH, STORE_PATH + '.corrupt-' + Date.now()) } catch (e2) {}
  }
  global.vaultState = st
  if (!global.vaultExitHook) {
    global.vaultExitHook = true
    process.on('exit', flushSync)
  }
  return st
}
function userFiles(st, key) {
  const out = []
  const f = st.data.files
  Object.keys(f).forEach(function (k) { if (f[k].owner === key) out.push(f[k]) })
  out.sort(function (a, b) { return b.createdAt - a.createdAt })
  return out
}

// ---------- config ----------

let cachedCfg = null
async function loadCfg() {
  if (cachedCfg) return cachedCfg
  let c = {}
  try {
    const mod = await import('../config.js')
    const root = mod.default || mod.config || mod
    c = (root && root.telegramStorage) || {}
  } catch (err) {}
  cachedCfg = c
  return c
}
function getToken(cfg) { return String(process.env.TG_STORAGE_TOKEN || cfg.token || '').trim() }
function getChatId(cfg, st) {
  return String(process.env.TG_STORAGE_CHAT || (st.data.settings && st.data.settings.chatId) || cfg.chatId || '').trim()
}

// ---------- Telegram client ----------

function cleanSecret(msg, token) {
  let s = String(msg || '')
  if (token) s = s.split(token).join('***')
  return s
}

function buildMultipart(fields, file) {
  const boundary = '----vault' + crypto.randomBytes(12).toString('hex')
  const parts = []
  Object.keys(fields).forEach(function (k) {
    parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + String(fields[k]) + '\r\n', 'utf8'))
  })
  const fname = String(file.name).replace(/["\r\n]/g, '')
  parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + file.field + '"; filename="' + fname + '"\r\nContent-Type: application/octet-stream\r\n\r\n', 'utf8'))
  parts.push(file.buffer)
  parts.push(Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8'))
  return { body: Buffer.concat(parts), type: 'multipart/form-data; boundary=' + boundary }
}

async function tgCall(token, method, fields, file) {
  const url = 'https://api.telegram.org/bot' + token + '/' + method
  let lastErr = null
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      let res
      if (file) {
        const mp = buildMultipart(fields || {}, file)
        res = await axios.post(url, mp.body, {
          headers: { 'Content-Type': mp.type, 'Content-Length': mp.body.length },
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          timeout: 180000
        })
      } else {
        res = await axios.post(url, fields || {}, { timeout: 30000 })
      }
      if (res.data && res.data.ok) return res.data.result
      throw new Error('Telegram: ' + ((res.data && res.data.description) || 'unknown error'))
    } catch (err) {
      const resp = err.response
      const data = resp && resp.data
      const status = resp && resp.status
      const desc = (data && data.description) || err.message
      lastErr = new Error(cleanSecret(desc, token))
      lastErr.status = status
      if (status === 429) {
        const wait = Math.min(30, Number(data && data.parameters && data.parameters.retry_after) || 3)
        await sleep(wait * 1000 + 300)
      } else if (!status || status >= 500) {
        await sleep(1500 * (attempt + 1))
      } else {
        break
      }
    }
  }
  throw lastErr
}

async function tgDownload(token, fileId) {
  const info = await tgCall(token, 'getFile', { file_id: fileId })
  if (!info || !info.file_path) throw new Error('Telegram did not return a file path')
  const url = 'https://api.telegram.org/file/bot' + token + '/' + info.file_path
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 120000, maxContentLength: Infinity })
      return Buffer.from(res.data)
    } catch (err) {
      lastErr = new Error(cleanSecret(err.message, token))
      await sleep(1200)
    }
  }
  throw lastErr
}

async function deleteEntry(token, defaultChat, entry) {
  let failed = 0
  const cid = entry.chatId || defaultChat
  for (const ch of entry.chunks) {
    if (!token || !cid) { failed++; continue }
    try { await tgCall(token, 'deleteMessage', { chat_id: cid, message_id: ch.mid }) } catch (err) { failed++ }
    await sleep(150)
  }
  return failed
}

// ---------- WhatsApp media detection ----------

function unwrap(msg) {
  let cur = msg
  for (let i = 0; i < 6 && cur; i++) {
    const inner = (cur.ephemeralMessage && cur.ephemeralMessage.message) ||
      (cur.viewOnceMessage && cur.viewOnceMessage.message) ||
      (cur.viewOnceMessageV2 && cur.viewOnceMessageV2.message) ||
      (cur.viewOnceMessageV2Extension && cur.viewOnceMessageV2Extension.message) ||
      (cur.documentWithCaptionMessage && cur.documentWithCaptionMessage.message) ||
      (cur.editedMessage && cur.editedMessage.message)
    if (!inner) break
    cur = inner
  }
  return cur
}

function findMedia(msg) {
  const u = unwrap(msg)
  if (!u || typeof u !== 'object') return null
  for (let i = 0; i < MEDIA_KEYS.length; i++) {
    const node = u[MEDIA_KEYS[i][0]]
    if (node) return { kind: MEDIA_KEYS[i][1], node: node, wrapper: u }
  }
  return null
}

function contextQuoted(msg) {
  const u = unwrap(msg)
  if (!u || typeof u !== 'object') return null
  const keys = Object.keys(u)
  for (let i = 0; i < keys.length; i++) {
    const n = u[keys[i]]
    if (n && typeof n === 'object' && n.contextInfo && n.contextInfo.quotedMessage) return n.contextInfo.quotedMessage
  }
  return null
}

function fromSerialized(obj) {
  if (!obj) return null
  if (obj.message && typeof obj.message === 'object') return obj.message
  if (obj.mtype && obj.msg) {
    const o = {}
    o[obj.mtype] = obj.msg
    return o
  }
  return null
}

function resolveMedia(m) {
  const sources = []
  function push(msg, holder) { if (msg && typeof msg === 'object') sources.push({ msg: msg, holder: holder }) }
  push(fromSerialized(m), m)
  push(m.raw && m.raw.message, m)
  const q = m.quoted
  if (q) {
    push(fromSerialized(q), q)
    push(q.raw && q.raw.message, q)
    push(q.fakeObj && q.fakeObj.message, q)
  }
  const own = (m.raw && m.raw.message) || m.message
  push(contextQuoted(own), null)
  for (let i = 0; i < sources.length; i++) {
    const f = findMedia(sources[i].msg)
    if (f) {
      f.holder = sources[i].holder
      return f
    }
  }
  return null
}

function nodeSize(node) {
  const v = node && node.fileLength
  if (v === undefined || v === null) return 0
  const n = Number(typeof v === 'object' && v.toString ? v.toString() : v)
  return Number.isFinite(n) ? n : 0
}

async function downloadMedia(conn, found) {
  const h = found.holder
  if (h && typeof h.download === 'function') {
    try {
      const b = await h.download()
      if (Buffer.isBuffer(b) && b.length) return b
    } catch (err) {}
  }
  try {
    const mod = await import('@hiroosy/baileys-lite')
    const fn = mod.downloadContentFromMessage || (mod.default && mod.default.downloadContentFromMessage)
    if (fn) {
      const stream = await fn(found.node, found.kind)
      const chunks = []
      for await (const c of stream) chunks.push(c)
      const b = Buffer.concat(chunks)
      if (b.length) return b
    }
  } catch (err) {}
  if (conn && typeof conn.downloadMediaMessage === 'function') {
    try {
      const b = await conn.downloadMediaMessage({ message: found.wrapper })
      if (Buffer.isBuffer(b) && b.length) return b
    } catch (err) {}
  }
  throw new Error('Could not download the media from WhatsApp')
}

function extFor(mime, fileName, kind) {
  const mm = /\.([A-Za-z0-9]{1,8})$/.exec(String(fileName || ''))
  if (mm) return mm[1].toLowerCase()
  const base = String(mime || '').split(';')[0].trim().toLowerCase()
  return MIME_EXT[base] || KIND_EXT[kind] || 'bin'
}
function docName(entry) {
  return /\.[A-Za-z0-9]{1,8}$/.test(entry.name) ? entry.name : entry.name + '.' + (entry.ext || 'bin')
}
function tgFileName(entry) {
  let n = docName(entry).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+/, '')
  if (!n || n === '.' ) n = entry.code + '.' + (entry.ext || 'bin')
  return n.slice(0, 80)
}

// ---------- UI pieces ----------

function setupError(c) {
  if (!c.token) {
    return errMsg('Storage is not configured') + '\n' +
      (c.isOwner
        ? '> ◈ Set *TG_STORAGE_TOKEN* (env) or *telegramStorage.token* in config.js\n' + hint('Then run ' + c.prefix + 'vault detect')
        : hint('Ask the bot owner to finish the setup'))
  }
  if (!c.chatId) {
    return errMsg('Storage channel is not set') + '\n' +
      (c.isOwner
        ? '> ◈ Post any message in the channel, then run *' + c.prefix + 'vault detect*'
        : hint('Ask the bot owner to finish the setup'))
  }
  return ''
}

function helpText(c) {
  const p = c.prefix
  const lines = [
    HEAD, '',
    sec('STORE'),
    '> ✦ *' + p + 'save [name]* - caption or reply to any image, video, audio or file',
    '',
    sec('RETRIEVE'),
    '> ✦ *' + p + 'myfiles [images|videos|audio|docs] [page]* - your codes',
    '> ✦ *' + p + 'getfile CODE [doc]* - get a file back (doc = original quality)',
    '> ✦ *' + p + 'vault find text* - search your files',
    '',
    sec('MANAGE'),
    '> ◈ *' + p + 'vault info CODE*',
    '> ◈ *' + p + 'vault rename CODE new name*',
    '> ◈ *' + p + 'delfile CODE* (or *all confirm*)',
    '> ◈ *' + p + 'vault share CODE* / *unshare CODE*',
    '> ◈ *' + p + 'vault stats*'
  ]
  if (c.isOwner) {
    lines.push('', sec('OWNER'),
      '> ◈ *' + p + 'vault status* - check bot and channel',
      '> ◈ *' + p + 'vault detect* - find the channel id automatically',
      '> ◈ *' + p + 'vault setchannel <id>*',
      '> ◈ *' + p + 'vault backup* / *restore* (reply to the JSON)')
  }
  lines.push('', hint('Max ' + fmtSize(LIM.maxFileBytes) + ' per file, ' + LIM.maxFiles + ' files per user'))
  return lines.join('\n')
}

function entryCard(e, title) {
  return [
    title ? okMsg(title) : HEAD, '',
    sec('FILE'),
    '> ◈ *Code:* `' + e.code + '`',
    '> ◈ *Name:* ' + e.name,
    '> ◈ *Type:* ' + e.kind + (e.ptt ? ' (voice note)' : ''),
    '> ◈ *Size:* ' + fmtSize(e.size) + (e.chunks.length > 1 ? ' (' + e.chunks.length + ' parts)' : ''),
    '> ◈ *Saved:* ' + fmtDate(e.createdAt),
    '> ◈ *Access:* ' + (e.public ? 'shared (anyone with the code)' : 'private'),
    '> ◈ *Downloads:* ' + (e.gets || 0)
  ].join('\n')
}

// ---------- sub commands ----------

async function cmdSave(c) {
  const m = c.m
  const err = setupError(c)
  if (err) return m.reply(err)
  if (busy.has(c.me)) return m.reply(warnMsg('You already have an upload running') + '\n' + hint('Wait for it to finish'))
  const found = resolveMedia(m)
  if (!found) {
    return m.reply(warnMsg('No media found') + '\n' +
      hint('Send a file with the caption ' + c.prefix + 'save, or reply to one with ' + c.prefix + 'save'))
  }
  const declared = nodeSize(found.node)
  if (declared > LIM.maxFileBytes) {
    return m.reply(errMsg('File too large') + '\n> ◈ *Limit:* ' + fmtSize(LIM.maxFileBytes) + '\n> ◈ *File:* ' + fmtSize(declared))
  }
  const mine = userFiles(c.st, c.me)
  if (mine.length >= LIM.maxFiles) {
    return m.reply(errMsg('File limit reached') + '\n' + hint('Delete something first: ' + c.prefix + 'delfile CODE'))
  }
  let used = 0
  mine.forEach(function (f) { used += f.size })

  busy.add(c.me)
  const react = async function (e) { try { if (typeof m.react === 'function') await m.react(e) } catch (e2) {} }
  try {
    await react('⏳')
    const buf = await downloadMedia(c.conn, found)
    if (buf.length > LIM.maxFileBytes) {
      await react('✕')
      return m.reply(errMsg('File too large') + '\n> ◈ *Limit:* ' + fmtSize(LIM.maxFileBytes))
    }
    if (used + buf.length > LIM.maxUserBytes) {
      await react('✕')
      return m.reply(errMsg('Storage quota exceeded') + '\n> ◈ *Used:* ' + fmtSize(used) + ' of ' + fmtSize(LIM.maxUserBytes))
    }

    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    for (let i = 0; i < mine.length; i++) {
      if (mine[i].sha256 === sha) {
        await react('✓')
        return m.reply(entryCard(mine[i], 'ALREADY STORED') + '\n\n' + hint('Same file found, nothing was uploaded again'))
      }
    }

    const node = found.node
    const mime = String(node.mimetype || KIND_MIME[found.kind])
    const ext = extFor(mime, node.fileName, found.kind)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const code = genCode(found.kind, c.st.data.files)
    const userName = cleanName(c.args.join(' '))
    const name = userName || cleanName(node.fileName) || (found.kind + '_' + stamp)

    const entry = {
      code: code, owner: c.me, kind: found.kind, name: name, ext: ext, mime: mime,
      size: buf.length, sha256: sha, chunks: [], chatId: c.chatId,
      createdAt: Date.now(), public: false, gets: 0,
      ptt: !!node.ptt, gif: !!node.gifPlayback, seconds: Number(node.seconds) || 0
    }

    const total = Math.max(1, Math.ceil(buf.length / CHUNK_BYTES))
    if (total > 1) await m.reply('〘 ⏳ 〙 *Uploading ' + total + ' parts* (' + fmtSize(buf.length) + ')')
    const uploaded = []
    try {
      for (let i = 0; i < total; i++) {
        const part = buf.subarray(i * CHUNK_BYTES, Math.min(buf.length, (i + 1) * CHUNK_BYTES))
        const fname = total === 1 ? tgFileName(entry) : code + '.part' + pad3(i + 1) + '.bin'
        const caption = '#' + code.replace('-', '_') + '\n' +
          'Type: ' + found.kind + '\n' +
          'Name: ' + name + '\n' +
          'Size: ' + fmtSize(buf.length) + '\n' +
          'Owner: ' + c.me + '\n' +
          'Part: ' + (i + 1) + '/' + total
        const res = await gate(function () {
          return tgCall(c.token, 'sendDocument',
            { chat_id: c.chatId, caption: caption, disable_notification: 'true' },
            { field: 'document', name: fname, buffer: part })
        })
        const doc = res && res.document
        if (!doc || !doc.file_id) throw new Error('Telegram returned no file id')
        uploaded.push({ mid: res.message_id, fid: doc.file_id, size: part.length })
      }
    } catch (upErr) {
      for (const u of uploaded) {
        try { await tgCall(c.token, 'deleteMessage', { chat_id: c.chatId, message_id: u.mid }) } catch (e3) {}
      }
      throw upErr
    }

    entry.chunks = uploaded
    c.st.data.files[code] = entry
    touch(c.st)
    await react('✓')
    return m.reply(entryCard(entry, 'STORED') + '\n\n' +
      sec('RETRIEVE') + '\n> ✦ *' + c.prefix + 'getfile ' + code + '*\n\n' +
      hint('Keep the code, or use ' + c.prefix + 'myfiles anytime'))
  } catch (e) {
    await react('✕')
    return m.reply(errMsg('Upload failed') + '\n> ◈ ' + errText(e))
  } finally {
    busy.delete(c.me)
  }
}

async function fetchBuffer(c, entry) {
  const parts = []
  for (const ch of entry.chunks) {
    parts.push(await gate(function () { return tgDownload(c.token, ch.fid) }))
  }
  const buf = Buffer.concat(parts)
  const sha = crypto.createHash('sha256').update(buf).digest('hex')
  if (sha !== entry.sha256) throw new Error('Integrity check failed, the stored data does not match')
  return buf
}

async function cmdGet(c) {
  const m = c.m
  const err = setupError(c)
  if (err) return m.reply(err)
  const code = parseCode(c.args[0])
  if (!code) return m.reply(warnMsg('Missing code') + '\n' + hint('Usage: ' + c.prefix + 'getfile IMG-K7M2Q'))
  const entry = c.st.data.files[code]
  if (!entry || (entry.owner !== c.me && !entry.public && !c.isOwner)) {
    return m.reply(errMsg('Not found') + '\n' + hint('Check the code, or list yours with ' + c.prefix + 'myfiles'))
  }
  const asDoc = c.args.slice(1).some(function (x) { return /^(doc|document|file|original)$/i.test(x) })
  const react = async function (e) { try { if (typeof m.react === 'function') await m.react(e) } catch (e2) {} }
  try {
    await react('⏳')
    const buf = await fetchBuffer(c, entry)
    const caption = '> ✦ *File:* ' + entry.name + '\n> ◈ *Code:* `' + entry.code + '`'
    const q = quotedOpt(m)
    let payload
    if (asDoc || entry.kind === 'document') {
      payload = { document: buf, mimetype: entry.mime, fileName: docName(entry), caption: caption }
    } else if (entry.kind === 'image') {
      payload = { image: buf, caption: caption }
    } else if (entry.kind === 'video') {
      payload = { video: buf, mimetype: entry.mime, caption: caption, gifPlayback: !!entry.gif }
    } else if (entry.kind === 'audio') {
      payload = entry.ptt
        ? { audio: buf, mimetype: 'audio/ogg; codecs=opus', ptt: true }
        : { audio: buf, mimetype: entry.mime || 'audio/mpeg', ptt: false }
    } else if (entry.kind === 'sticker') {
      payload = { sticker: buf }
    } else {
      payload = { document: buf, mimetype: entry.mime, fileName: docName(entry), caption: caption }
    }
    await c.conn.sendMessage(c.chat, payload, q)
    entry.gets = (entry.gets || 0) + 1
    entry.lastGetAt = Date.now()
    touch(c.st)
    await react('✓')
  } catch (e) {
    await react('✕')
    return m.reply(errMsg('Could not get the file') + '\n> ◈ ' + errText(e))
  }
}

async function cmdList(c) {
  const m = c.m
  let kind = ''
  let page = 1
  c.args.forEach(function (a) {
    const t = String(a).toLowerCase()
    if (/^\d+$/.test(t)) { page = Math.max(1, parseInt(t, 10)); return }
    Object.keys(KIND_FILTER).forEach(function (k) { if (KIND_FILTER[k].indexOf(t) !== -1) kind = k })
  })
  let files = userFiles(c.st, c.me)
  const all = files.length
  if (kind === 'shared') files = files.filter(function (f) { return f.public })
  else if (kind) files = files.filter(function (f) { return f.kind === kind })
  if (!all) {
    return m.reply(HEAD + '\n\n' + warnMsg('No files yet') + '\n' + hint('Send a file with the caption ' + c.prefix + 'save'))
  }
  if (!files.length) return m.reply(warnMsg('No files match this filter'))
  const pages = Math.max(1, Math.ceil(files.length / LIM.pageSize))
  page = Math.min(page, pages)
  const slice = files.slice((page - 1) * LIM.pageSize, page * LIM.pageSize)

  const lines = [HEAD, '', sec('FILES') + '  (' + page + '/' + pages + ', ' + files.length + ' total)']
  const rows = []
  slice.forEach(function (e) {
    lines.push('> ✦ `' + e.code + '` ' + trunc(e.name, 28) + ' (' + fmtSize(e.size) + ')' + (e.public ? ' [shared]' : ''))
    rows.push({
      title: e.code,
      description: trunc(e.name + ' - ' + fmtSize(e.size), 70),
      id: c.prefix + 'vault get ' + e.code
    })
  })
  lines.push('', hint('Get one: ' + c.prefix + 'getfile CODE' + (page < pages ? '  |  Next: ' + c.prefix + 'myfiles ' + (kind ? kind + ' ' : '') + (page + 1) : '')))
  const text = lines.join('\n')

  const flow = []
  if (page < pages) flow.push({ text: 'Next page', id: c.prefix + 'vault list ' + (kind ? kind + ' ' : '') + (page + 1) })
  flow.push({ text: 'Open a file', sections: [{ title: 'Your files', rows: rows }] })
  try {
    if (typeof c.conn.sendButton === 'function') {
      await c.conn.sendButton(c.chat, { text: text, footer: 'Saziki Vault', nativeFlow: flow }, m)
      return
    }
  } catch (e) {}
  return m.reply(text)
}

function ownEntry(c, codeArg) {
  const code = parseCode(codeArg)
  if (!code) return { error: warnMsg('Missing or invalid code') }
  const e = c.st.data.files[code]
  if (!e || (e.owner !== c.me && !c.isOwner)) return { error: errMsg('Not found') }
  return { entry: e }
}

async function cmdInfo(c) {
  const r = ownEntry(c, c.args[0])
  if (r.error) return c.m.reply(r.error)
  return c.m.reply(entryCard(r.entry, '') + '\n\n' + hint(c.prefix + 'getfile ' + r.entry.code))
}

async function cmdRename(c) {
  const r = ownEntry(c, c.args[0])
  if (r.error) return c.m.reply(r.error)
  const name = cleanName(c.args.slice(1).join(' '))
  if (!name) return c.m.reply(warnMsg('Missing name') + '\n' + hint('Usage: ' + c.prefix + 'vault rename CODE new name'))
  r.entry.name = name
  touch(c.st)
  return c.m.reply(okMsg('RENAMED') + '\n> ◈ *' + r.entry.code + '* is now *' + name + '*')
}

async function cmdShare(c, flag) {
  const r = ownEntry(c, c.args[0])
  if (r.error) return c.m.reply(r.error)
  r.entry.public = flag
  touch(c.st)
  if (flag) {
    return c.m.reply(okMsg('SHARED') + '\n> ◈ Anyone with *' + r.entry.code + '* can now get this file.\n' +
      hint('Undo with ' + c.prefix + 'vault unshare ' + r.entry.code))
  }
  return c.m.reply(okMsg('PRIVATE') + '\n> ◈ Only you can get *' + r.entry.code + '* now.')
}

async function cmdDel(c) {
  const m = c.m
  let targets = []
  if (String(c.args[0] || '').toLowerCase() === 'all') {
    const mine = userFiles(c.st, c.me)
    if (!mine.length) return m.reply(warnMsg('You have no files'))
    if (String(c.args[1] || '').toLowerCase() !== 'confirm') {
      return m.reply(warnMsg('Delete all ' + mine.length + ' files?') + '\n' + hint('Confirm with ' + c.prefix + 'delfile all confirm'))
    }
    targets = mine
  } else {
    c.args.forEach(function (a) {
      const code = parseCode(a)
      const e = code && c.st.data.files[code]
      if (e && (e.owner === c.me || c.isOwner) && targets.indexOf(e) === -1) targets.push(e)
    })
  }
  if (!targets.length) return m.reply(warnMsg('No matching files') + '\n' + hint('Usage: ' + c.prefix + 'delfile CODE [CODE...]'))
  let failed = 0
  for (const e of targets) {
    failed += await deleteEntry(c.token, c.chatId, e)
    delete c.st.data.files[e.code]
  }
  touch(c.st)
  let out = okMsg('DELETED') + '\n> ◈ *Files removed:* ' + targets.length
  if (failed) out += '\n> ⚠ *' + failed + '* Telegram message(s) could not be removed from the channel'
  return m.reply(out)
}

async function cmdFind(c) {
  const q = c.args.join(' ').trim().toLowerCase()
  if (!q) return c.m.reply(warnMsg('Missing search text'))
  const hits = userFiles(c.st, c.me).filter(function (f) {
    return f.name.toLowerCase().indexOf(q) !== -1 || f.code.toLowerCase().indexOf(q) !== -1
  }).slice(0, 15)
  if (!hits.length) return c.m.reply(warnMsg('Nothing found for "' + trunc(q, 30) + '"'))
  const lines = [HEAD, '', sec('RESULTS')]
  hits.forEach(function (e) {
    lines.push('> ✦ `' + e.code + '` ' + trunc(e.name, 28) + ' (' + fmtSize(e.size) + ')')
  })
  lines.push('', hint(c.prefix + 'getfile CODE'))
  return c.m.reply(lines.join('\n'))
}

async function cmdStats(c) {
  const mine = userFiles(c.st, c.me)
  let used = 0
  const by = { image: 0, video: 0, audio: 0, sticker: 0, document: 0 }
  mine.forEach(function (f) { used += f.size; by[f.kind] = (by[f.kind] || 0) + 1 })
  const lines = [
    HEAD, '',
    sec('QUOTA'),
    '> ◈ *Files:* ' + mine.length + ' / ' + LIM.maxFiles,
    '> ' + bar(mine.length / LIM.maxFiles) + ' ' + Math.round(mine.length / LIM.maxFiles * 100) + '%',
    '> ◈ *Space:* ' + fmtSize(used) + ' / ' + fmtSize(LIM.maxUserBytes),
    '> ' + bar(used / LIM.maxUserBytes) + ' ' + Math.round(used / LIM.maxUserBytes * 100) + '%',
    '',
    sec('BREAKDOWN'),
    '> ✦ Images: ' + by.image + '   Videos: ' + by.video,
    '> ✦ Audio: ' + by.audio + '   Docs: ' + by.document + '   Stickers: ' + by.sticker
  ]
  if (c.isOwner) {
    const all = Object.keys(c.st.data.files).map(function (k) { return c.st.data.files[k] })
    let total = 0
    const owners = {}
    all.forEach(function (f) { total += f.size; owners[f.owner] = 1 })
    lines.push('', sec('GLOBAL'),
      '> ◈ *Files:* ' + all.length,
      '> ◈ *Users:* ' + Object.keys(owners).length,
      '> ◈ *Space:* ' + fmtSize(total))
  }
  return c.m.reply(lines.join('\n'))
}

// ---------- owner commands ----------

async function cmdStatus(c) {
  if (!c.isOwner) return c.m.reply(errMsg('Owner only'))
  const lines = [HEAD, '', sec('SETUP')]
  lines.push('> ◈ *Token:* ' + (c.token ? 'set' : 'MISSING'))
  lines.push('> ◈ *Channel id:* ' + (c.chatId || 'MISSING'))
  if (c.token) {
    try {
      const me = await tgCall(c.token, 'getMe', {})
      lines.push('> ◈ *Bot:* @' + me.username)
      if (c.chatId) {
        try {
          const chat = await tgCall(c.token, 'getChat', { chat_id: c.chatId })
          lines.push('> ◈ *Channel:* ' + (chat.title || chat.username || chat.id) + ' (' + chat.type + ')')
          const mem = await tgCall(c.token, 'getChatMember', { chat_id: c.chatId, user_id: me.id })
          lines.push('> ◈ *Bot role:* ' + mem.status)
          if (mem.status === 'administrator') {
            lines.push('> ◈ *Can post:* ' + (mem.can_post_messages ? 'yes' : 'NO'))
            lines.push('> ◈ *Can delete:* ' + (mem.can_delete_messages ? 'yes' : 'NO'))
          } else if (mem.status !== 'creator') {
            lines.push('> ⚠ The bot is not an admin of this channel')
          }
        } catch (e) {
          lines.push('> ✕ *Channel check failed:* ' + errText(e))
        }
      }
    } catch (e) {
      lines.push('> ✕ *Token check failed:* ' + errText(e))
    }
  }
  const files = Object.keys(c.st.data.files).length
  lines.push('', sec('LIBRARY'), '> ◈ *Stored files:* ' + files)
  return c.m.reply(lines.join('\n'))
}

async function cmdDetect(c) {
  if (!c.isOwner) return c.m.reply(errMsg('Owner only'))
  if (!c.token) return c.m.reply(setupError(c))
  let updates
  const params = { limit: 100, timeout: 0, allowed_updates: ['channel_post', 'my_chat_member', 'message'] }
  try {
    updates = await tgCall(c.token, 'getUpdates', params)
  } catch (e) {
    if (/webhook/i.test(errText(e))) {
      await tgCall(c.token, 'deleteWebhook', { drop_pending_updates: false })
      updates = await tgCall(c.token, 'getUpdates', params)
    } else {
      return c.m.reply(errMsg('Detect failed') + '\n> ◈ ' + errText(e))
    }
  }
  const seen = {}
  ;(updates || []).forEach(function (u) {
    const ch = (u.channel_post && u.channel_post.chat) || (u.my_chat_member && u.my_chat_member.chat) || (u.message && u.message.chat)
    if (ch && ch.type !== 'private') seen[ch.id] = ch
  })
  const ids = Object.keys(seen)
  if (!ids.length) {
    return c.m.reply(warnMsg('No channel seen yet') + '\n' +
      '> ◈ Make sure the bot is an *admin* of the channel\n' +
      '> ◈ Post any message in the channel\n' +
      hint('Then run ' + c.prefix + 'vault detect again'))
  }
  if (ids.length > 1) {
    const l = [warnMsg('Several chats found'), '']
    ids.forEach(function (id) { l.push('> ✦ `' + id + '` ' + (seen[id].title || '') + ' (' + seen[id].type + ')') })
    l.push('', hint('Pick one: ' + c.prefix + 'vault setchannel <id>'))
    return c.m.reply(l.join('\n'))
  }
  const id = ids[0]
  c.st.data.settings.chatId = String(id)
  touch(c.st)
  return c.m.reply(okMsg('CHANNEL SET') + '\n> ◈ *Id:* `' + id + '`\n> ◈ *Title:* ' + (seen[id].title || '-') + '\n' +
    hint('Run ' + c.prefix + 'vault status to verify permissions'))
}

async function cmdSetChannel(c) {
  if (!c.isOwner) return c.m.reply(errMsg('Owner only'))
  if (!c.token) return c.m.reply(setupError(c))
  const id = String(c.args[0] || '').trim()
  if (!/^-?\d+$/.test(id) && !/^@\w+$/.test(id)) {
    return c.m.reply(warnMsg('Invalid id') + '\n' + hint('Example: ' + c.prefix + 'vault setchannel -1001234567890'))
  }
  try {
    const chat = await tgCall(c.token, 'getChat', { chat_id: id })
    c.st.data.settings.chatId = String(chat.id)
    touch(c.st)
    return c.m.reply(okMsg('CHANNEL SET') + '\n> ◈ *Id:* `' + chat.id + '`\n> ◈ *Title:* ' + (chat.title || '-'))
  } catch (e) {
    return c.m.reply(errMsg('Channel not reachable') + '\n> ◈ ' + errText(e))
  }
}

async function cmdBackup(c) {
  if (!c.isOwner) return c.m.reply(errMsg('Owner only'))
  const json = JSON.stringify({ version: 1, exportedAt: Date.now(), files: c.st.data.files })
  const buf = Buffer.from(json, 'utf8')
  const fname = 'vault-backup-' + new Date().toISOString().slice(0, 10) + '.json'
  await c.conn.sendMessage(c.chat, { document: buf, mimetype: 'application/json', fileName: fname }, quotedOpt(c.m))
  let remote = ''
  if (c.token && c.chatId) {
    try {
      await tgCall(c.token, 'sendDocument',
        { chat_id: c.chatId, caption: '#VAULT_BACKUP ' + fname, disable_notification: 'true' },
        { field: 'document', name: fname, buffer: buf })
      remote = '\n> ◈ A copy was also uploaded to the channel'
    } catch (e) {
      remote = '\n> ⚠ Channel copy failed: ' + errText(e)
    }
  }
  return c.m.reply(okMsg('BACKUP READY') + '\n> ◈ *Files indexed:* ' + Object.keys(c.st.data.files).length + remote + '\n' +
    hint('Restore by replying to the JSON with ' + c.prefix + 'vault restore'))
}

async function cmdRestore(c) {
  if (!c.isOwner) return c.m.reply(errMsg('Owner only'))
  const found = resolveMedia(c.m)
  if (!found || found.kind !== 'document') {
    return c.m.reply(warnMsg('Reply to a vault backup JSON file') + '\n' + hint(c.prefix + 'vault restore'))
  }
  try {
    const buf = await downloadMedia(c.conn, found)
    const data = JSON.parse(buf.toString('utf8'))
    const files = data && data.files
    if (!files || typeof files !== 'object') throw new Error('Not a vault backup')
    let added = 0
    let skipped = 0
    Object.keys(files).forEach(function (k) {
      const e = files[k]
      const okShape = e && parseCode(e.code) === k && typeof e.owner === 'string' &&
        Array.isArray(e.chunks) && e.chunks.length && e.chunks.every(function (ch) { return ch && typeof ch.fid === 'string' }) &&
        typeof e.sha256 === 'string' && ['image', 'video', 'audio', 'sticker', 'document'].indexOf(e.kind) !== -1
      if (!okShape) { skipped++; return }
      if (c.st.data.files[k]) { skipped++; return }
      c.st.data.files[k] = e
      added++
    })
    touch(c.st)
    return c.m.reply(okMsg('RESTORED') + '\n> ◈ *Added:* ' + added + '\n> ◈ *Skipped:* ' + skipped)
  } catch (e) {
    return c.m.reply(errMsg('Restore failed') + '\n> ◈ ' + errText(e))
  }
}

// ---------- entry point ----------

async function handler(m, ctx) {
  const conn = ctx.conn
  const prefix = ctx.usedPrefix || '.'
  const command = String(ctx.command || '').toLowerCase()
  const args = Array.isArray(ctx.args) ? ctx.args.slice() : []
  const isOwner = !!(ctx.isOwner || m.senderIsOwner)
  const me = userKey(m.sender || (m.key && (m.key.participant || m.key.remoteJid)))
  const chat = m.chat || (m.key && m.key.remoteJid)
  if (!me || !chat) return

  try {
    const st = getState()
    const cfg = await loadCfg()
    const c = {
      m: m, conn: conn, prefix: prefix, me: me, chat: chat, isOwner: isOwner,
      st: st, token: getToken(cfg), chatId: getChatId(cfg, st), args: args
    }

    let sub = ''
    if (MAIN.indexOf(command) !== -1) {
      sub = String(args.shift() || '').toLowerCase()
    } else {
      sub = DIRECT[command] || ''
    }
    sub = SUBS[sub] || sub

    if (!sub) {
      if (resolveMedia(m)) sub = 'save'
      else sub = userFiles(st, me).length ? 'list' : 'help'
    } else if (!SUB_GROUPS[sub] && parseCode(sub)) {
      args.unshift(sub)
      sub = 'get'
    }

    switch (sub) {
      case 'save': return await cmdSave(c)
      case 'list': return await cmdList(c)
      case 'get': return await cmdGet(c)
      case 'info': return await cmdInfo(c)
      case 'rename': return await cmdRename(c)
      case 'del': return await cmdDel(c)
      case 'share': return await cmdShare(c, true)
      case 'unshare': return await cmdShare(c, false)
      case 'find': return await cmdFind(c)
      case 'stats': return await cmdStats(c)
      case 'status': return await cmdStatus(c)
      case 'detect': return await cmdDetect(c)
      case 'setchannel': return await cmdSetChannel(c)
      case 'backup': return await cmdBackup(c)
      case 'restore': return await cmdRestore(c)
      case 'help': return await m.reply(helpText(c))
      default:
        return await m.reply(warnMsg('Unknown option') + '\n' + hint('See ' + prefix + 'vault help'))
    }
  } catch (e) {
    return m.reply(errMsg('Vault error') + '\n> ◈ ' + trunc(errText(e), 200))
  }
}

handler.help = ['vault', 'save', 'myfiles', 'getfile', 'delfile']
handler.tags = ['tools']
handler.command = ['vault', 'cloud', 'tgstore', 'save', 'myfiles', 'getfile', 'delfile']
handler.cooldown = 2000

export default handler