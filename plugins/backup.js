/**
 * plugins/backup.js
 * Owner-only: zip the whole bot project and send it to the owner's private chat.
 * Commands: backup | botzip | zipbot | backupbot | getbot
 * Modes:    (none) code + database, no WhatsApp session
 *           code   code only, no database, no .env, no cookies
 *           full   everything including WhatsApp session (sensitive)
 *           info   dry run, shows what would be included
 * Env: BACKUP_PART_MB (90) BACKUP_FILE_MB (25) BACKUP_MAX_PARTS (12) BACKUP_EXCLUDE (comma list)
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'

function envNum(name, def) {
  var v = parseFloat(process.env[name] || '')
  return v > 0 ? v : def
}

var ROOT = process.cwd()
var PART_MAX = envNum('BACKUP_PART_MB', 90) * 1048576
var FILE_MAX = Math.min(envNum('BACKUP_FILE_MB', 25) * 1048576, PART_MAX * 0.8)
var MAX_PARTS = Math.max(1, Math.floor(envNum('BACKUP_MAX_PARTS', 12)))
var MAX_FILES_PER_PART = 50000
var MAX_FILES_TOTAL = 200000
var TMP_PREFIX = 'saziki-backup-'

var busy = false

var ALWAYS_DIRS = {
  'node_modules': 1, '.git': 1, '.cache': 1, '.npm': 1, '.local': 1, '.pm2': 1,
  'tmp': 1, 'temp': 1, 'logs': 1, '.trash': 1
}
var ALWAYS_FILES = {
  'yt-dlp': 1, 'yt-dlp_linux': 1, 'yt-dlp_macos': 1, 'yt-dlp.exe': 1,
  'ffmpeg': 1, 'ffprobe': 1, '.ds_store': 1, 'nohup.out': 1, 'thumbs.db': 1
}
var SESSION_RE = /^(sessions?|auth|auth_info\w*|baileys_auth\w*|baileys_store\w*|sub-?bots?|jadi-?bots?|serbot|\.wwebjs_auth)$/i
var STORE_EXT = /\.(zip|gz|tgz|7z|rar|mp3|mp4|m4a|ogg|opus|mkv|webm|jpg|jpeg|png|webp|gif)$/i

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function fmtBytes(n) {
  n = Number(n) || 0
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB'
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB'
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB'
  return n + ' B'
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms) })
}

async function react(m, emoji) {
  try { if (typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

function normJid(id) {
  id = String(id || '')
  var at = id.indexOf('@')
  if (at < 0) return id
  var user = id.slice(0, at).split(':')[0]
  return user + '@' + id.slice(at + 1)
}

function extraExcludes() {
  var raw = String(process.env.BACKUP_EXCLUDE || '')
  return raw.split(',').map(function (s) { return s.trim().replace(/^\/+|\/+$/g, '') }).filter(Boolean)
}

async function botSlug() {
  try {
    var mod = await import('../config.js')
    var cfg = mod.default || mod.config || mod
    var n = String((cfg && cfg.botName) || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    if (n) return n
  } catch (err) {}
  return 'saziki-bot'
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
}

function cleanStaleTmp() {
  try {
    var base = os.tmpdir()
    var names = fs.readdirSync(base)
    var now = Date.now()
    for (var i = 0; i < names.length; i++) {
      if (names[i].indexOf(TMP_PREFIX) !== 0) continue
      var p = path.join(base, names[i])
      try {
        if (now - fs.statSync(p).mtimeMs > 3600 * 1000) fs.rmSync(p, { recursive: true, force: true })
      } catch (err) {}
    }
  } catch (err) {}
}

/* ------------------------------------------------------------------ */
/* scanning                                                            */
/* ------------------------------------------------------------------ */

function matchesExtra(extra, name, rel) {
  for (var i = 0; i < extra.length; i++) {
    if (extra[i] === name || extra[i] === rel) return true
  }
  return false
}

function dirVerdict(name, rel, depth, mode, extra) {
  var low = name.toLowerCase()
  if (ALWAYS_DIRS[low]) return 'skip'
  if (/cache$/i.test(name) || /^work_/.test(name)) return 'skip'
  if (matchesExtra(extra, name, rel)) return 'skip'
  if (depth === 0 && mode !== 'full' && SESSION_RE.test(name)) return 'session'
  if (depth === 0 && mode === 'code' && low === 'database') return 'skip'
  return ''
}

function fileVerdict(name, rel, depth, mode, extra) {
  var low = name.toLowerCase()
  if (ALWAYS_FILES[low]) return 'skip'
  if (/\.(log|tmp|swp|pid)$/i.test(name) || name.charAt(name.length - 1) === '~') return 'skip'
  if (/^core\.\d+$/.test(name)) return 'skip'
  if (matchesExtra(extra, name, rel)) return 'skip'
  if (depth === 0 && mode !== 'full' && low === 'creds.json') return 'session'
  if (mode === 'code' && (low === '.env' || low.indexOf('.env.') === 0 || /cookies/i.test(name))) return 'skip'
  return ''
}

function scan(mode) {
  var res = { files: [], tops: {}, sessions: [], big: [], total: 0 }
  var extra = extraExcludes()

  function addTop(rel, size) {
    var key = rel.split('/')[0]
    if (!res.tops[key]) res.tops[key] = { size: 0, count: 0 }
    res.tops[key].size += size
    res.tops[key].count++
  }

  function walk(abs, rel, depth) {
    var list
    try { list = fs.readdirSync(abs, { withFileTypes: true }) } catch (err) { return }
    for (var i = 0; i < list.length; i++) {
      var ent = list[i]
      var name = ent.name
      var r = rel ? rel + '/' + name : name
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        var dv = dirVerdict(name, r, depth, mode, extra)
        if (dv === 'session') { res.sessions.push(r); continue }
        if (dv) continue
        if (depth < 25) walk(path.join(abs, name), r, depth + 1)
      } else if (ent.isFile()) {
        var fv = fileVerdict(name, r, depth, mode, extra)
        if (fv === 'session') { res.sessions.push(r); continue }
        if (fv) continue
        var st
        try { st = fs.statSync(path.join(abs, name)) } catch (err) { continue }
        if (st.size > FILE_MAX) { res.big.push({ rel: r, size: st.size }); continue }
        if (res.files.length >= MAX_FILES_TOTAL) continue
        res.files.push({
          abs: path.join(abs, name),
          rel: r,
          size: st.size,
          mtime: Math.floor(st.mtimeMs / 1000),
          mode: st.mode & 511
        })
        res.total += st.size
        addTop(r, st.size)
      }
    }
  }

  walk(ROOT, '', 0)
  return res
}

/* ------------------------------------------------------------------ */
/* ZIP writer (streams to disk, pure Node)                             */
/* ------------------------------------------------------------------ */

var CRC_TABLE = (function () {
  var t = new Uint32Array(256)
  for (var n = 0; n < 256; n++) {
    var c = n
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  var c = 0xFFFFFFFF
  for (var i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function dosTime(sec) {
  var d = new Date((sec > 315532800 ? sec : 315532800) * 1000)
  var year = Math.max(1980, d.getUTCFullYear())
  var time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1)
  var date = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()
  return { time: time & 0xFFFF, date: date & 0xFFFF }
}

function writeAll(fd, buf) {
  var off = 0
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off)
}

function prepare(raw, name) {
  var method = 0
  var body = raw
  if (raw.length > 64 && !STORE_EXT.test(name)) {
    var def = zlib.deflateRawSync(raw, { level: 6 })
    if (def.length < raw.length) { method = 8; body = def }
  }
  return { body: body, method: method, crc: crc32(raw), size: raw.length }
}

function makePart(file) {
  var fd = fs.openSync(file, 'w')
  var p = { file: file, offset: 0, count: 0, centralSize: 0, central: [], rawBytes: 0 }

  p.add = function (name, prep, mtime, mode) {
    var nameBuf = Buffer.from(name, 'utf8')
    var dt = dosTime(mtime)
    var lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0x0800, 6)
    lh.writeUInt16LE(prep.method, 8)
    lh.writeUInt16LE(dt.time, 10)
    lh.writeUInt16LE(dt.date, 12)
    lh.writeUInt32LE(prep.crc, 14)
    lh.writeUInt32LE(prep.body.length, 18)
    lh.writeUInt32LE(prep.size, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)

    var localOffset = p.offset
    writeAll(fd, lh)
    writeAll(fd, nameBuf)
    writeAll(fd, prep.body)
    p.offset += 30 + nameBuf.length + prep.body.length

    var ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE((3 << 8) | 20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0x0800, 8)
    ch.writeUInt16LE(prep.method, 10)
    ch.writeUInt16LE(dt.time, 12)
    ch.writeUInt16LE(dt.date, 14)
    ch.writeUInt32LE(prep.crc, 16)
    ch.writeUInt32LE(prep.body.length, 20)
    ch.writeUInt32LE(prep.size, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt16LE(0, 30)
    ch.writeUInt16LE(0, 32)
    ch.writeUInt16LE(0, 34)
    ch.writeUInt16LE(0, 36)
    ch.writeUInt32LE(((32768 | ((mode & 511) || 420)) << 16) >>> 0, 38)
    ch.writeUInt32LE(localOffset, 42)
    p.central.push(ch)
    p.central.push(nameBuf)
    p.centralSize += 46 + nameBuf.length
    p.count++
    p.rawBytes += prep.size
  }

  p.finish = function () {
    var cd = Buffer.concat(p.central)
    var cdStart = p.offset
    writeAll(fd, cd)
    var end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(0, 4)
    end.writeUInt16LE(0, 6)
    end.writeUInt16LE(p.count, 8)
    end.writeUInt16LE(p.count, 10)
    end.writeUInt32LE(cd.length, 12)
    end.writeUInt32LE(cdStart, 16)
    end.writeUInt16LE(0, 20)
    writeAll(fd, end)
    fs.closeSync(fd)
    p.central = []
    p.size = cdStart + cd.length + 22
  }

  p.abort = function () {
    try { fs.closeSync(fd) } catch (err) {}
  }

  return p
}

async function buildParts(entries, tmpDir, onProgress, makeManifest) {
  var parts = []
  var cur = null
  var unreadable = []
  var done = 0

  function openPart() {
    if (parts.length >= MAX_PARTS) {
      throw new Error('The backup needs more than ' + MAX_PARTS + ' parts. Use "code" mode or raise BACKUP_MAX_PARTS.')
    }
    cur = makePart(path.join(tmpDir, 'part' + (parts.length + 1) + '.zip'))
    parts.push(cur)
  }

  function put(name, raw, mtime, mode) {
    var prep = prepare(raw, name)
    if (!cur) openPart()
    var need = prep.body.length + Buffer.byteLength(name) * 2 + 400
    if (cur.count > 0 && (cur.offset + cur.centralSize + need > PART_MAX || cur.count >= MAX_FILES_PER_PART)) {
      cur.finish()
      openPart()
    }
    cur.add(name, prep, mtime, mode)
  }

  try {
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i]
      var raw
      try {
        raw = await fs.promises.readFile(e.abs)
      } catch (err) {
        unreadable.push(e.rel)
        continue
      }
      if (raw.length > FILE_MAX) { unreadable.push(e.rel); continue }
      put(e.rel, raw, e.mtime, e.mode)
      done++
      if (done % 20 === 0) onProgress(done, entries.length)
    }
    var manifest = Buffer.from(makeManifest(entries.length - unreadable.length, unreadable), 'utf8')
    put('BACKUP_INFO.txt', manifest, Math.floor(Date.now() / 1000), 420)
    if (cur) { cur.finish(); cur = null }
  } catch (err) {
    if (cur) cur.abort()
    throw err
  }
  return { parts: parts, unreadable: unreadable }
}

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */

function helpText(prefix) {
  return [
    '⌘ *𝗕𝗢𝗧 𝗕𝗔𝗖𝗞𝗨𝗣* ⌘',
    '',
    '✦ *𝗨𝗦𝗔𝗚𝗘*',
    '> ✦ *' + prefix + 'backup:* code + database (no WhatsApp session)',
    '> ✦ *' + prefix + 'backup code:* source code only, safe to share',
    '> ✦ *' + prefix + 'backup full:* everything including the session',
    '> ✦ *' + prefix + 'backup info:* preview what will be included',
    '',
    '✦ *𝗡𝗢𝗧𝗘𝗦*',
    '> ◈ The ZIP always arrives in your private chat',
    '> ◈ Large backups are split into parts of ' + Math.round(PART_MAX / 1048576) + ' MB',
    '> ◈ node_modules, .git, caches and logs are never included',
    '',
    '▷ _Owner only_'
  ].join('\n')
}

function modeLabel(mode) {
  if (mode === 'full') return 'Full (with session)'
  if (mode === 'code') return 'Code only'
  return 'Standard (code + database)'
}

function topLines(scanRes, limit) {
  var keys = Object.keys(scanRes.tops).sort(function (a, b) { return scanRes.tops[b].size - scanRes.tops[a].size })
  var rows = []
  for (var i = 0; i < keys.length && i < limit; i++) {
    var t = scanRes.tops[keys[i]]
    rows.push('> ◈ *' + keys[i] + ':* ' + fmtBytes(t.size) + ' (' + t.count + ' files)')
  }
  if (keys.length > limit) rows.push('> ◈ *...and ' + (keys.length - limit) + ' more items*')
  return rows
}

function bigLines(scanRes, limit) {
  var rows = []
  var list = scanRes.big.slice().sort(function (a, b) { return b.size - a.size })
  for (var i = 0; i < list.length && i < limit; i++) {
    rows.push('> ⚠ ' + list[i].rel + ' (' + fmtBytes(list[i].size) + ')')
  }
  if (list.length > limit) rows.push('> ⚠ ...and ' + (list.length - limit) + ' more')
  return rows
}

function makeStatus(conn, m, mode) {
  var key = null
  var last = 0
  return async function (step, force) {
    var now = Date.now()
    if (!force && now - last < 2000) return
    last = now
    var text = '〘 ⏳ 〙 *Creating backup*\n> ◈ *Mode:* ' + modeLabel(mode) + '\n> ◈ *Step:* ' + step
    try {
      if (key) {
        await conn.sendMessage(m.chat, { text: text, edit: key })
      } else {
        var s = await conn.sendMessage(m.chat, { text: text }, { quoted: m.raw || m })
        key = (s && s.key) ? s.key : null
      }
    } catch (err) {}
  }
}

async function sendPart(conn, target, part, fileName, caption) {
  try {
    await conn.sendMessage(target, {
      document: { url: part.file },
      mimetype: 'application/zip',
      fileName: fileName,
      caption: caption
    })
  } catch (err) {
    var buf = fs.readFileSync(part.file)
    await conn.sendMessage(target, {
      document: buf,
      mimetype: 'application/zip',
      fileName: fileName,
      caption: caption
    })
  }
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

async function handler(m, ctx) {
  ctx = ctx || {}
  var conn = ctx.conn
  var prefix = ctx.usedPrefix || '.'
  var isOwner = !!(ctx.isOwner || m.senderIsOwner)

  if (!isOwner) {
    return m.reply('〘 ✕ 〙 *Owner only*\n> ◈ This command is restricted to the bot owner.')
  }

  var words = Array.isArray(ctx.args) ? ctx.args.map(String) : String(ctx.args == null ? '' : ctx.args).split(/\s+/)
  words = words.filter(Boolean).map(function (w) { return w.toLowerCase() })

  var mode = 'standard'
  var info = false
  for (var i = 0; i < words.length; i++) {
    if (words[i] === 'help') return m.reply(helpText(prefix))
    if (words[i] === 'full' || words[i] === 'all') mode = 'full'
    else if (words[i] === 'code' || words[i] === 'src') mode = 'code'
    else if (words[i] === 'info' || words[i] === 'list' || words[i] === 'dry') info = true
  }

  if (busy) return m.reply('〘 ⏳ 〙 *Still working*\n> ◈ A backup is already running.')
  busy = true

  var tmpDir = ''
  try {
    await react(m, '⏳')
    cleanStaleTmp()

    var res = scan(mode)
    if (!res.files.length) throw new Error('No files found to back up')

    if (info) {
      var maxParts = Math.max(1, Math.ceil(res.total / PART_MAX))
      var rows = ['⌘ *𝗕𝗔𝗖𝗞𝗨𝗣 𝗣𝗥𝗘𝗩𝗜𝗘𝗪* ⌘', '', '✦ *𝗦𝗨𝗠𝗠𝗔𝗥𝗬*']
      rows.push('> ✦ *Mode:* ' + modeLabel(mode))
      rows.push('> ✦ *Files:* ' + res.files.length)
      rows.push('> ✦ *Raw size:* ' + fmtBytes(res.total))
      rows.push('> ◈ *Parts:* up to ' + maxParts + ' (compressed is usually much smaller)')
      rows.push('', '✦ *𝗕𝗬 𝗙𝗢𝗟𝗗𝗘𝗥*')
      rows = rows.concat(topLines(res, 10))
      if (res.sessions.length) {
        rows.push('', '✦ *𝗘𝗫𝗖𝗟𝗨𝗗𝗘𝗗 (𝗦𝗘𝗦𝗦𝗜𝗢𝗡)*')
        rows.push('> ◈ ' + res.sessions.slice(0, 6).join(', '))
      }
      if (res.big.length) {
        rows.push('', '✦ *𝗦𝗞𝗜𝗣𝗣𝗘𝗗 (𝗢𝗩𝗘𝗥 ' + fmtBytes(FILE_MAX) + ')*')
        rows = rows.concat(bigLines(res, 6))
      }
      rows.push('', '▷ _' + prefix + 'backup starts the real backup_')
      await react(m, '✅')
      return m.reply(rows.join('\n'))
    }

    var status = makeStatus(conn, m, mode)
    await status('Scanning (' + res.files.length + ' files)', true)

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX))
    var slug = await botSlug()
    var base = slug + '-backup-' + stamp() + (mode === 'full' ? '-full' : (mode === 'code' ? '-code' : ''))
    var startedAt = Date.now()

    var built = await buildParts(
      res.files,
      tmpDir,
      function (done, total) { status('Compressing ' + done + '/' + total) },
      function (count, unreadable) {
        var t = []
        t.push('Backup of ' + slug)
        t.push('Created: ' + new Date().toISOString())
        t.push('Mode: ' + modeLabel(mode))
        t.push('Files: ' + count)
        t.push('Node: ' + process.version)
        t.push('')
        t.push('Restore: unzip every part into the same folder, then run "npm install".')
        t.push('node_modules, .git, caches, logs and yt-dlp/ffmpeg binaries are not included.')
        if (res.sessions.length) t.push('Excluded session paths: ' + res.sessions.join(', '))
        if (res.big.length) {
          t.push('')
          t.push('Skipped (too large):')
          res.big.forEach(function (b) { t.push('  ' + b.rel + ' (' + fmtBytes(b.size) + ')') })
        }
        if (unreadable.length) {
          t.push('')
          t.push('Skipped (unreadable):')
          unreadable.forEach(function (u) { t.push('  ' + u) })
        }
        return t.join('\n') + '\n'
      }
    )

    var parts = built.parts
    var totalZip = 0
    parts.forEach(function (p) { totalZip += p.size })

    var target = normJid(m.sender)
    var inGroup = String(m.chat || '').endsWith('@g.us')

    for (var pi = 0; pi < parts.length; pi++) {
      var p = parts[pi]
      var fileName = parts.length === 1 ? base + '.zip' : base + '-part' + (pi + 1) + 'of' + parts.length + '.zip'
      await status('Sending part ' + (pi + 1) + '/' + parts.length + ' (' + fmtBytes(p.size) + ')', true)
      var caption = [
        '〘 ✓ 〙 *Bot backup*' + (parts.length > 1 ? ' (part ' + (pi + 1) + '/' + parts.length + ')' : ''),
        '> ✦ *Mode:* ' + modeLabel(mode),
        '> ✦ *Files:* ' + p.count,
        '> ✦ *Size:* ' + fmtBytes(p.size),
        '',
        '▷ _Private, do not forward_'
      ].join('\n')
      await sendPart(conn, target, p, fileName, caption)
      if (pi + 1 < parts.length) await sleep(1500)
    }

    var secs = ((Date.now() - startedAt) / 1000).toFixed(1)
    var out = [
      '〘 ✓ 〙 *Backup sent*',
      '> ✦ *Files:* ' + (res.files.length - built.unreadable.length),
      '> ✦ *Parts:* ' + parts.length,
      '> ✦ *ZIP size:* ' + fmtBytes(totalZip),
      '> ✦ *Time:* ' + secs + 's',
      '> ◈ *Delivered to:* ' + (inGroup ? 'your private chat' : 'this chat')
    ]
    if (res.sessions.length) out.push('> ◈ *Session excluded.* Use "' + prefix + 'backup full" to include it')
    if (res.big.length) {
      out.push('> ⚠ *Skipped ' + res.big.length + ' large file(s):*')
      out = out.concat(bigLines(res, 5))
    }
    if (built.unreadable.length) out.push('> ⚠ *Unreadable:* ' + built.unreadable.length)
    if (mode === 'full') out.push('', '> ⚠ This ZIP contains the WhatsApp session. Anyone with it can control the bot account.')
    out.push('', '▷ _Unzip all parts into one folder, then npm install_')
    await react(m, '✅')
    return m.reply(out.join('\n'))
  } catch (err) {
    await react(m, '❌')
    var msg = String(err && err.message ? err.message : err).replace(/\s+/g, ' ').slice(0, 250)
    return m.reply('〘 ✕ 〙 *Backup failed*\n> ◈ ' + msg)
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (err) {}
    }
    busy = false
  }
}

handler.help = ['backup', 'backup code', 'backup full', 'backup info']
handler.tags = ['owner']
handler.command = ['backup', 'botzip', 'zipbot', 'backupbot', 'getbot']
handler.cooldown = 10000

export default handler