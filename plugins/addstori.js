/**
 * plugins/addstori.js
 * Owner-only: post a video / image / voice note / text to the bot's WhatsApp status.
 * Commands: addstori | addstory | poststory | delstori | liststori
 * Options: bg:#7c3aed  font:0-5 (text/voice)  who:all|contacts|groups|me
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'

var ROOT = process.cwd()
var STORE_FILE = path.join(ROOT, 'database', 'stories.json')
var STATUS_JID = 'status@broadcast'
var MAX_KEEP = 20
var AUDIENCE_TTL = 5 * 60 * 1000
var MAX_AUDIENCE = 3000
var MAX_VIDEO_SECONDS = 60
var MAX_VIDEO_BYTES = 60 * 1048576
var FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'

var PALETTE = ['#7c3aed', '#0f766e', '#be185d', '#1d4ed8', '#b45309', '#15803d', '#111827', '#9333ea', '#0e7490', '#b91c1c']
var COLOR_NAMES = {
  lime: '#65a30d', purple: '#7c3aed', violet: '#9333ea', pink: '#be185d', blue: '#1d4ed8',
  teal: '#0f766e', green: '#15803d', red: '#b91c1c', orange: '#b45309', dark: '#111827', black: '#0b0d12'
}

var audienceCache = { at: 0, list: [] }

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

async function react(m, emoji) {
  try { if (typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

function normJid(id) {
  id = String(id || '')
  var at = id.indexOf('@')
  if (at < 0) return ''
  var user = id.slice(0, at).split(':')[0]
  var server = id.slice(at + 1)
  if (!user) return ''
  return user + '@' + server
}

function fmtBytes(n) {
  n = Number(n) || 0
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB'
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB'
  return n + ' B'
}

function toNumber(v) {
  if (v && typeof v === 'object' && typeof v.toNumber === 'function') {
    try { return v.toNumber() } catch (err) { return 0 }
  }
  return Number(v) || 0
}

/* ------------------------------------------------------------------ */
/* store (last posted stories, needed for delete)                      */
/* ------------------------------------------------------------------ */

function readStore() {
  try {
    var data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
    if (data && Array.isArray(data.items)) return data
  } catch (err) {}
  return { items: [] }
}

function writeStore(data) {
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true })
    var tmp = STORE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(data))
    fs.renameSync(tmp, STORE_FILE)
  } catch (err) {}
}

function saveEntry(entry) {
  var data = readStore()
  data.items.unshift(entry)
  if (data.items.length > MAX_KEEP) data.items = data.items.slice(0, MAX_KEEP)
  writeStore(data)
}

/* ------------------------------------------------------------------ */
/* audience (statusJidList)                                            */
/* ------------------------------------------------------------------ */

function collectKeys(node, add, depth) {
  if (!node || typeof node !== 'object' || depth > 3) return
  var keys = Object.keys(node)
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i]
    if (/^\d{8,15}$/.test(k)) add(k + '@s.whatsapp.net')
    else if (/^\d{8,15}@s\.whatsapp\.net$/.test(k)) add(k)
    else if (/@lid$/.test(k)) add(k)
    else if (typeof node[k] === 'object') collectKeys(node[k], add, depth + 1)
  }
}

async function getAudience(conn, scope) {
  scope = scope || 'all'
  if (audienceCache.scope === scope && audienceCache.list.length && Date.now() - audienceCache.at < AUDIENCE_TTL) return audienceCache.list
  var set = {}
  function add(j) {
    j = normJid(j)
    if (j && /@(s\.whatsapp\.net|lid)$/.test(j)) set[j] = 1
  }

  // always: the bot itself and the owners (so the owner can see the story)
  try { if (conn.user && conn.user.id) add(conn.user.id) } catch (err) {}
  try { if (conn.user && conn.user.lid) add(conn.user.lid) } catch (err) {}
  try {
    var mod = await import('../config.js')
    var cfg = mod.default || mod.config || mod
    var owners = (cfg && cfg.ownerNumbers) || []
    for (var o = 0; o < owners.length; o++) add(String(owners[o]).replace(/\D/g, '') + '@s.whatsapp.net')
  } catch (err) {}

  if (scope === 'all' || scope === 'contacts') {
    try {
      var reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'database', 'registered-users.json'), 'utf8'))
      collectKeys(reg, add, 0)
    } catch (err) {}
    try {
      var contacts = (conn.store && conn.store.contacts) || conn.contacts
      if (contacts && typeof contacts === 'object') {
        Object.keys(contacts).forEach(function (k) {
          if (/@s\.whatsapp\.net$/.test(k)) add(k)
        })
      }
    } catch (err) {}
  }

  if (scope === 'all' || scope === 'groups') {
    try {
      if (typeof conn.groupFetchAllParticipating === 'function') {
        var groups = await conn.groupFetchAllParticipating()
        Object.keys(groups || {}).forEach(function (gid) {
          var parts = (groups[gid] && groups[gid].participants) || []
          for (var i = 0; i < parts.length; i++) {
            var p = parts[i]
            // prefer the phone number, fall back to whatever id the group gives
            add(p.phoneNumber || p.jid || p.id)
          }
        })
      }
    } catch (err) {}
  }

  var list = Object.keys(set)
  // drop a lid when its phone twin is already present is not possible without a map, so just cap the size
  if (list.length > MAX_AUDIENCE) list = list.slice(0, MAX_AUDIENCE)
  audienceCache = { at: Date.now(), list: list, scope: scope }
  return list
}

/* ------------------------------------------------------------------ */
/* message parsing                                                     */
/* ------------------------------------------------------------------ */

var WRAPPERS = [
  'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension',
  'documentWithCaptionMessage', 'editedMessage'
]

function unwrap(msg) {
  var cur = msg
  for (var guard = 0; guard < 6; guard++) {
    if (!cur || typeof cur !== 'object') return cur
    var next = null
    for (var i = 0; i < WRAPPERS.length; i++) {
      var w = cur[WRAPPERS[i]]
      if (w && w.message) { next = w.message; break }
    }
    if (!next) return cur
    cur = next
  }
  return cur
}

function findMedia(msg) {
  var u = unwrap(msg)
  if (!u || typeof u !== 'object') return null
  var kinds = [['videoMessage', 'video'], ['imageMessage', 'image'], ['audioMessage', 'audio']]
  for (var i = 0; i < kinds.length; i++) {
    if (u[kinds[i][0]]) return { type: kinds[i][1], node: u[kinds[i][0]] }
  }
  return null
}

function findText(msg) {
  var u = unwrap(msg)
  if (!u || typeof u !== 'object') return ''
  if (typeof u.conversation === 'string') return u.conversation
  if (u.extendedTextMessage && typeof u.extendedTextMessage.text === 'string') return u.extendedTextMessage.text
  var media = findMedia(u)
  if (media && typeof media.node.caption === 'string') return media.node.caption
  return ''
}

function findQuotedMessage(msg) {
  var u = unwrap(msg)
  if (!u || typeof u !== 'object') return null
  var keys = Object.keys(u)
  for (var i = 0; i < keys.length; i++) {
    var v = u[keys[i]]
    if (v && typeof v === 'object' && v.contextInfo && v.contextInfo.quotedMessage) return v.contextInfo.quotedMessage
  }
  return null
}

function ownRoot(m) {
  if (m && m.raw && m.raw.message) return m.raw.message
  if (m && m.message) return m.message
  return null
}

function quotedRoot(m) {
  var q = findQuotedMessage(ownRoot(m))
  if (q) return q
  if (m && m.quoted) {
    if (m.quoted.raw && m.quoted.raw.message) return m.quoted.raw.message
    if (m.quoted.message) return m.quoted.message
  }
  return null
}

/* ------------------------------------------------------------------ */
/* media download                                                      */
/* ------------------------------------------------------------------ */

async function downloadMedia(conn, holder, root, media, key) {
  var buf = null

  if (holder && typeof holder.download === 'function') {
    try {
      var b1 = await holder.download()
      if (Buffer.isBuffer(b1) && b1.length) buf = b1
    } catch (err) {}
  }

  if (!buf && typeof conn.downloadMediaMessage === 'function') {
    try {
      var b2 = await conn.downloadMediaMessage({ key: key || {}, message: root })
      if (Buffer.isBuffer(b2) && b2.length) buf = b2
    } catch (err) {}
  }

  if (!buf) {
    try {
      var lib = await import('@hiroosy/baileys-lite')
      var dl = lib.downloadContentFromMessage || (lib.default && lib.default.downloadContentFromMessage)
      if (typeof dl === 'function') {
        var stream = await dl(media.node, media.type)
        var chunks = []
        for await (var chunk of stream) chunks.push(chunk)
        var b3 = Buffer.concat(chunks)
        if (b3.length) buf = b3
      }
    } catch (err) {}
  }

  if (!buf) throw new Error('Could not download the media (it may have expired)')
  return buf
}

/* ------------------------------------------------------------------ */
/* ffmpeg: make media status-friendly                                  */
/* ------------------------------------------------------------------ */

function runFfmpeg(args) {
  return new Promise(function (resolve, reject) {
    var proc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y'].concat(args), { stdio: ['ignore', 'ignore', 'pipe'] })
    var err = ''
    proc.stderr.on('data', function (d) { if (err.length < 3000) err += d })
    var timer = setTimeout(function () { try { proc.kill('SIGKILL') } catch (e) {} }, 180000)
    proc.once('error', function (e) { clearTimeout(timer); reject(e) })
    proc.once('close', function (code) {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(err.trim().split('\n').pop() || ('ffmpeg exited ' + code)))
    })
  })
}

async function withTemp(buf, task) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story_' + crypto.randomBytes(3).toString('hex') + '_'))
  try {
    var input = path.join(dir, 'in.bin')
    fs.writeFileSync(input, buf)
    return await task(input, dir)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) {}
  }
}

// H.264 + AAC mp4, max 60s, even dimensions, max 720 on the short side: what status always plays.
async function prepareVideo(buf) {
  try {
    return await withTemp(buf, async function (input, dir) {
      var out = path.join(dir, 'out.mp4')
      await runFfmpeg([
        '-i', input, '-t', String(MAX_VIDEO_SECONDS),
        '-vf', "scale='if(gt(iw,ih),-2,min(720,iw))':'if(gt(iw,ih),min(720,ih),-2)',format=yuv420p",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-profile:v', 'main',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out
      ])
      var res = fs.readFileSync(out)
      return res.length ? res : buf
    })
  } catch (err) {
    if (err && err.code === 'ENOENT') return buf // ffmpeg not installed: send as is
    throw err
  }
}

// Opus in an ogg container, mono: the voice-note format.
async function prepareVoice(buf) {
  try {
    return await withTemp(buf, async function (input, dir) {
      var out = path.join(dir, 'out.ogg')
      await runFfmpeg(['-i', input, '-vn', '-t', '300', '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-ar', '48000', out])
      var res = fs.readFileSync(out)
      return res.length ? res : buf
    })
  } catch (err) {
    if (err && err.code === 'ENOENT') return buf
    throw err
  }
}

/* ------------------------------------------------------------------ */
/* options                                                             */
/* ------------------------------------------------------------------ */

function parseOptions(raw) {
  var opts = { bg: '', font: -1, who: 'all' }
  var text = String(raw || '').replace(/(^|\s)(bg|font|who):(\S+)/gi, function (all, sp, key, val) {
    key = key.toLowerCase()
    if (key === 'bg') {
      var v = val.toLowerCase()
      if (COLOR_NAMES[v]) opts.bg = COLOR_NAMES[v]
      else if (/^#?[0-9a-f]{6}$/i.test(v)) opts.bg = '#' + v.replace('#', '')
    } else if (key === 'who') {
      var w = val.toLowerCase()
      if (w === 'all' || w === 'contacts' || w === 'groups' || w === 'me') opts.who = w
    } else if (key === 'font') {
      var n = parseInt(val, 10)
      if (n >= 0 && n <= 5) opts.font = n
    }
    return sp
  })
  opts.text = text.replace(/\s+/g, ' ').trim()
  return opts
}

function randomColor() {
  return PALETTE[Math.floor(Math.random() * PALETTE.length)]
}

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */

function helpText(prefix) {
  return [
    '⌘ *𝗔𝗗𝗗 𝗦𝗧𝗢𝗥𝗬* ⌘',
    '',
    '✦ *𝗨𝗦𝗔𝗚𝗘*',
    '> ✦ *Reply to a video/photo/voice:* ' + prefix + 'addstori [caption]',
    '> ✦ *Send a video/photo with caption:* ' + prefix + 'addstori [caption]',
    '> ✦ *Text story:* ' + prefix + 'addstori your text',
    '> ✦ *Reply to a text:* ' + prefix + 'addstori',
    '',
    '✦ *𝗢𝗣𝗧𝗜𝗢𝗡𝗦 (𝗧𝗘𝗫𝗧)*',
    '> ◈ *Color:* bg:#7c3aed or bg:purple',
    '> ◈ *Font:* font:0 to font:5',
    '> ◈ *Audience:* who:all | contacts | groups | me',
    '',
    '✦ *𝗠𝗔𝗡𝗔𝗚𝗘*',
    '> ◈ *' + prefix + 'liststori:* last posted stories',
    '> ◈ *' + prefix + 'delstori [n]:* delete a story (default: the last one)',
    '',
    '▷ _Owner only_'
  ].join('\n')
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

async function handler(m, ctx) {
  ctx = ctx || {}
  var conn = ctx.conn
  var prefix = ctx.usedPrefix || '.'
  var command = String(ctx.command || '').toLowerCase()
  var isOwner = !!(ctx.isOwner || m.senderIsOwner)

  if (!isOwner) {
    return m.reply('〘 ✕ 〙 *Owner only*\n> ◈ This command is restricted to the bot owner.')
  }
  if (!conn || typeof conn.sendMessage !== 'function') {
    return m.reply('〘 ✕ 〙 *Failed*\n> ◈ Connection is not available.')
  }

  /* ---- list ---- */
  if (command === 'liststori') {
    var items = readStore().items
    if (!items.length) return m.reply('〘 ◈ 〙 *No stories yet*\n> ◈ Nothing has been posted from this bot.')
    var rows = ['⌘ *𝗦𝗧𝗢𝗥𝗜𝗘𝗦* ⌘', '', '✦ *𝗟𝗔𝗦𝗧 ' + items.length + '*']
    for (var i = 0; i < items.length; i++) {
      var it = items[i]
      var when = new Date(it.at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
      rows.push('> ✦ *' + (i + 1) + '.* ' + it.type + ' | ' + it.viewers + ' viewers | ' + when)
      if (it.preview) rows.push('> ◈ ' + it.preview)
    }
    rows.push('', '▷ _' + prefix + 'delstori <n> removes one_')
    return m.reply(rows.join('\n'))
  }

  /* ---- delete ---- */
  if (command === 'delstori') {
    var data = readStore()
    if (!data.items.length) return m.reply('〘 ◈ 〙 *Nothing to delete*')
    var idx = parseInt((ctx.args && ctx.args[0]) || '1', 10)
    if (!(idx >= 1 && idx <= data.items.length)) {
      return m.reply('〘 ⚠ 〙 *Invalid number*\n> ◈ Use a number from ' + prefix + 'liststori')
    }
    var target = data.items[idx - 1]
    await react(m, '⏳')
    try {
      var list = await getAudience(conn, 'all')
      await conn.sendMessage(STATUS_JID, { delete: target.key }, { statusJidList: list })
      data.items.splice(idx - 1, 1)
      writeStore(data)
      await react(m, '✅')
      return m.reply('〘 ✓ 〙 *Story deleted*\n> ✦ *Type:* ' + target.type)
    } catch (err) {
      await react(m, '❌')
      return m.reply('〘 ✕ 〙 *Delete failed*\n> ◈ ' + String(err && err.message ? err.message : err).slice(0, 200))
    }
  }

  /* ---- post ---- */
  var rawText = (typeof ctx.text === 'string' && ctx.text.trim())
    ? ctx.text
    : ((ctx.args && ctx.args.length) ? ctx.args.join(' ') : '')
  var opts = parseOptions(rawText)

  var source = null
  var qRoot = quotedRoot(m)
  var qMedia = qRoot ? findMedia(qRoot) : null
  if (qMedia) {
    var qKey = (m.quoted && m.quoted.key) || null
    source = { holder: m.quoted, root: qRoot, media: qMedia, key: qKey }
  } else {
    var oRoot = ownRoot(m)
    var oMedia = oRoot ? findMedia(oRoot) : null
    if (oMedia) source = { holder: m, root: oRoot, media: oMedia, key: m.key || (m.raw && m.raw.key) || null }
  }

  var caption = opts.text
  var textBody = opts.text
  if (!source && !textBody && qRoot) textBody = String(findText(qRoot) || '').trim()

  if (!source && !textBody) return m.reply(helpText(prefix))

  await react(m, '⏳')
  try {
    var audience = opts.who === 'me' ? await getAudience(conn, 'none') : await getAudience(conn, opts.who)
    if (!audience.length) throw new Error('No audience found for the status')

    var content
    var sendOpts = { statusJidList: audience, broadcast: true }
    var typeLabel = 'Text'
    var preview = ''
    var warn = ''

    if (source) {
      var media = source.media
      var buf = await downloadMedia(conn, source.holder, source.root, media, source.key)
      var mime = String(media.node.mimetype || '')
      if (media.type === 'video') {
        typeLabel = 'Video'
        var secs = toNumber(media.node.seconds)
        if (secs > 90) warn = 'Video is ' + secs + 's long. WhatsApp may trim or reject videos over 90s.'
        if (buf.length > MAX_VIDEO_BYTES * 2) throw new Error('Video is too large for a status (' + fmtBytes(buf.length) + ')')
        buf = await prepareVideo(buf)
        content = { video: buf, mimetype: 'video/mp4' }
        if (caption) content.caption = caption
        if (media.node.gifPlayback) content.gifPlayback = true
      } else if (media.type === 'image') {
        typeLabel = 'Image'
        content = { image: buf }
        if (mime) content.mimetype = mime
        if (caption) content.caption = caption
      } else {
        typeLabel = 'Voice'
        buf = await prepareVoice(buf)
        content = { audio: buf, mimetype: 'audio/ogg; codecs=opus', ptt: true }
        sendOpts.backgroundColor = opts.bg || randomColor()
      }
      preview = caption.slice(0, 60)
    } else {
      content = { text: textBody }
      sendOpts.backgroundColor = opts.bg || randomColor()
      sendOpts.font = opts.font >= 0 ? opts.font : Math.floor(Math.random() * 6)
      preview = textBody.slice(0, 60)
    }

    var sent = await conn.sendMessage(STATUS_JID, content, sendOpts)
    var key = (sent && sent.key) || null
    if (key) {
      saveEntry({
        key: key,
        type: typeLabel,
        preview: preview,
        viewers: audience.length,
        at: Date.now()
      })
    }

    await react(m, '✅')
    var lines = [
      '〘 ✓ 〙 *Story posted*',
      '> ✦ *Type:* ' + typeLabel,
      '> ✦ *Audience:* ' + audience.length + ' contacts'
    ]
    if (source) lines.push('> ◈ *Size:* ' + fmtBytes(content.video ? content.video.length : (content.image ? content.image.length : content.audio.length)))
    if (preview) lines.push('> ◈ *Text:* ' + preview)
    if (warn) lines.push('> ⚠ ' + warn)
    lines.push('', '▷ _' + prefix + 'delstori removes the last story_')
    return m.reply(lines.join('\n'))
  } catch (err) {
    await react(m, '❌')
    return m.reply('〘 ✕ 〙 *Story failed*\n> ◈ ' + String(err && err.message ? err.message : err).slice(0, 250))
  }
}

handler.help = ['addstori', 'delstori', 'liststori']
handler.tags = ['owner']
handler.command = ['addstori', 'addstory', 'poststory', 'delstori', 'liststori']

export default handler