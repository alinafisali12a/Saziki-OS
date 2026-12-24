// plugins/an1.js
// AN1 downloader: search an1.com, download the APK on the server and send it as a document.

import fs from 'fs'
import path from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'

var ROOT = process.cwd()
var BASE = 'https://an1.com'
var TMP = path.join(ROOT, 'temp', 'an1')
var MAX_MB = parseInt(process.env.AN1_MAX_MB || '1900', 10) || 1900
var MAX_PARALLEL = parseInt(process.env.AN1_PARALLEL || '2', 10) || 2
var UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'
var COMMANDS = ['an1', 'an1dl', 'an1apk', 'modapk']
var SESSION_TTL = 15 * 60 * 1000

var active = 0
var busy = new Set()
var sessions = new Map()

// ---------------------------------------------------------------- helpers

function bold(s) {
  return String(s).toUpperCase().replace(/[A-Z0-9]/g, function (ch) {
    var c = ch.charCodeAt(0)
    if (c >= 65 && c <= 90) return String.fromCodePoint(0x1D5D4 + c - 65)
    return String.fromCodePoint(0x1D7EC + c - 48)
  })
}

var HEAD = '\u2318 *' + bold('AN1 MODS') + '* \u2318'

function section(name) {
  return '\u2726 *' + bold(name) + '*'
}

function decodeEnt(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function stripTags(s) {
  return decodeEnt(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function absUrl(href, base) {
  try { return new URL(decodeEnt(href), base || BASE + '/').href } catch (err) { return '' }
}

function safeName(s) {
  var n = String(s || 'app').replace(/[\\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim()
  return n.slice(0, 120) || 'app'
}

function fmtMB(bytes) {
  return (Number(bytes || 0) / 1048576).toFixed(1) + ' MB'
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms) })
}

function bar(p) {
  p = Math.max(0, Math.min(1, p))
  var n = Math.round(p * 10)
  return '\u25b0'.repeat(n) + '\u25b1'.repeat(10 - n)
}

function fileSize(f) {
  try { return fs.statSync(f).size } catch (err) { return 0 }
}

function freeBytes(dir) {
  try {
    var s = fs.statfsSync(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch (err) {
    return 0
  }
}

async function react(m, emoji) {
  try { if (m && typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

function queryFrom(ctx, m) {
  var raw = ''
  if (Array.isArray(ctx.args) && ctx.args.length) raw = ctx.args.join(' ')
  else raw = String(ctx.text || '')
  raw = raw.trim()
  var first = raw.split(/\s+/)[0] || ''
  var bare = first.replace(/^[^a-z0-9]+/i, '').toLowerCase()
  if (bare && COMMANDS.indexOf(bare) !== -1) raw = raw.slice(first.length).trim()
  if (!raw && m && m.quoted) raw = String(m.quoted.text || m.quoted.body || m.quoted.caption || '').trim()
  return raw
}

function pruneTmp() {
  try {
    if (!fs.existsSync(TMP)) return
    var now = Date.now()
    fs.readdirSync(TMP).forEach(function (n) {
      var p = path.join(TMP, n)
      try {
        if (now - fs.statSync(p).mtimeMs > 3 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true })
      } catch (err) {}
    })
  } catch (err) {}
}

// ---------------------------------------------------------------- an1.com scraping

async function fetchText(url, referer) {
  var ctl = new AbortController()
  var t = setTimeout(function () { ctl.abort() }, 25000)
  try {
    var headers = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    }
    if (referer) headers['Referer'] = referer
    var res = await fetch(url, { headers: headers, signal: ctl.signal, redirect: 'follow' })
    var text = await res.text()
    return { status: res.status, url: res.url || url, text: text }
  } catch (err) {
    var code = err && err.cause && err.cause.code ? ' (' + err.cause.code + ')' : ''
    throw new Error('Could not reach an1.com' + code)
  } finally {
    clearTimeout(t)
  }
}

async function searchApps(query, page) {
  var url = BASE + '/?story=' + encodeURIComponent(query) + '&do=search&subaction=search'
  if (page > 1) url += '&search_start=' + page + '&full_search=0&result_from=' + ((page - 1) * 10 + 1)
  var r = await fetchText(url, BASE + '/')
  if (r.status !== 200) throw new Error('an1.com answered with HTTP ' + r.status)

  var parts = r.text.split('<div class="item_app">')
  var out = []
  var seen = {}
  for (var i = 1; i < parts.length; i++) {
    var part = parts[i]
    var hm = part.match(/href=["']((?:https?:\/\/(?:www\.)?an1\.com)?\/?\d+-[^"'?#]+\.html)["']/i)
    if (!hm) continue
    var link = absUrl(hm[1], BASE + '/')
    if (!link || seen[link]) continue
    seen[link] = true
    var idm = link.match(/\/(\d+)-/)
    var tm = part.match(/<a[^>]+title=["']([^"']+)["']/i)
    var im = part.match(/<img[^>]+src=["']([^"']+)["']/i)
    var dm = part.match(/class=["']developer[^"']*["'][^>]*>([^<]*)</i)
    out.push({
      id: idm ? idm[1] : '',
      url: link,
      name: tm ? decodeEnt(tm[1]) : link,
      image: im ? absUrl(im[1], BASE + '/') : '',
      developer: dm ? decodeEnt(dm[1]).trim() : ''
    })
  }
  return out
}

async function appInfo(url) {
  var r = await fetchText(url, BASE + '/')
  if (r.status !== 200) throw new Error('App page answered with HTTP ' + r.status)
  var h = r.text
  var info = { url: r.url }

  var nm = h.match(/<meta\s+itemprop=["']name["']\s+content=["']([^"']+)["']/i)
  if (nm) {
    info.name = decodeEnt(nm[1]).trim()
  } else {
    var h1 = h.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
    if (h1) info.name = stripTags(h1[1]).replace(/^Download\s+/i, '').replace(/\s+free on android$/i, '')
  }
  var vm = h.match(/itemprop=["']softwareVersion["'][^>]*>([^<]+)</i)
  if (vm) info.version = decodeEnt(vm[1]).trim()
  var sm = h.match(/itemprop=["']fileSize["'][^>]*>([^<]+)</i)
  if (sm) info.size = decodeEnt(sm[1]).trim()
  var im = h.match(/itemprop=["']image["'][^>]*src=["']([^"']+)["']/i)
  if (im) info.image = absUrl(im[1], BASE + '/')
  var pm = h.match(/itemprop=["']publisher["'][\s\S]*?<span[^>]*itemprop=["']name["'][^>]*>([^<]+)</i)
  if (pm) info.developer = decodeEnt(pm[1]).trim()
  var dw = h.match(/href=["']([^"']*\/file_\d+[^"']*\.html)["']/i)
  if (dw) info.dw = absUrl(dw[1], BASE + '/')
  var idm = String(r.url).match(/\/(\d+)-/)
  if (idm) info.id = idm[1]
  return info
}

async function dwFiles(dwUrl, referer) {
  var r = await fetchText(dwUrl, referer)
  if (r.status !== 200) throw new Error('Download page answered with HTTP ' + r.status)
  var h = r.text
  var urls = []
  function addUrl(u) {
    u = decodeEnt(u)
    if (!u || /an1store/i.test(u)) return
    if (urls.indexOf(u) === -1) urls.push(u)
  }
  var pre = h.match(/<a[^>]*id=["']pre_download["'][^>]*href=["']([^"']+)["']/i)
  if (pre) addUrl(pre[1])
  var m1
  var re1 = /https?:\/\/files\.an1\.[a-z]+\/[^"'\s<>\\]+/gi
  while ((m1 = re1.exec(h))) addUrl(m1[0])
  var re2 = /https?:\/\/[^"'\s<>\\]+\.(?:apk|xapk|apks|zip|obb)(?:\?[^"'\s<>\\]*)?/gi
  while ((m1 = re2.exec(h))) addUrl(m1[0])

  var title = ''
  var tm = h.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
  if (tm) title = stripTags(tm[1])
  return { urls: urls, title: title }
}

// ---------------------------------------------------------------- file download

async function probeSize(url) {
  var ctl = new AbortController()
  var t = setTimeout(function () { ctl.abort() }, 25000)
  try {
    var res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Range': 'bytes=0-0', 'Accept': '*/*' },
      signal: ctl.signal,
      redirect: 'follow'
    })
    var total = 0
    var cr = res.headers.get('content-range')
    var m = cr ? cr.match(/\/(\d+)\s*$/) : null
    if (m) total = parseInt(m[1], 10)
    else if (res.status === 200) total = Number(res.headers.get('content-length')) || 0
    try { await res.body.cancel() } catch (err) {}
    return { ok: res.status === 200 || res.status === 206, status: res.status, total: total }
  } catch (err) {
    return { ok: false, status: 0, total: 0 }
  } finally {
    clearTimeout(t)
  }
}

async function attemptOnce(url, dest, startAt, onProgress) {
  var ctl = new AbortController()
  var idle = null
  function bump() {
    if (idle) clearTimeout(idle)
    idle = setTimeout(function () { ctl.abort() }, 45000)
  }
  try {
    bump()
    var headers = { 'User-Agent': UA, 'Accept': '*/*', 'Referer': BASE + '/' }
    if (startAt > 0) headers['Range'] = 'bytes=' + startAt + '-'
    var res = await fetch(url, { headers: headers, signal: ctl.signal, redirect: 'follow' })
    if (res.status === 416) {
      try { await res.body.cancel() } catch (err) {}
      return
    }
    if (!res.ok) {
      var e = new Error('HTTP ' + res.status)
      e.fatal = res.status >= 400 && res.status < 500
      throw e
    }
    var resumed = startAt > 0 && res.status === 206
    var counter = { n: resumed ? startAt : 0 }
    var tx = new Transform({
      transform: function (chunk, enc, cb) {
        counter.n += chunk.length
        bump()
        if (onProgress) onProgress(counter.n)
        cb(null, chunk)
      }
    })
    await pipeline(Readable.fromWeb(res.body), tx, fs.createWriteStream(dest, { flags: resumed ? 'a' : 'w' }))
  } finally {
    if (idle) clearTimeout(idle)
  }
}

async function downloadFile(url, dest, total, onProgress) {
  var lastErr = null
  try { fs.unlinkSync(dest) } catch (err) {}
  for (var attempt = 1; attempt <= 4; attempt++) {
    var start = fileSize(dest)
    try {
      await attemptOnce(url, dest, start, onProgress)
      var size = fileSize(dest)
      if (total && size < total) {
        lastErr = new Error('Incomplete download (' + fmtMB(size) + ' of ' + fmtMB(total) + ')')
        await sleep(1500 * attempt)
        continue
      }
      if (size < 10000) throw new Error('Downloaded file is empty')
      return size
    } catch (err) {
      lastErr = err
      if (err && err.fatal) break
      await sleep(1500 * attempt)
    }
  }
  throw new Error('Download failed: ' + (lastErr && lastErr.message ? lastErr.message : 'unknown error'))
}

// ---------------------------------------------------------------- messages

function helpText(prefix, cmd) {
  return [
    HEAD,
    '',
    section('USAGE'),
    '> \u2726 *Search:* ' + prefix + cmd + ' capcut',
    '> \u2726 *Pick a result:* ' + prefix + cmd + ' 1',
    '> \u25c8 *Direct link:* ' + prefix + cmd + ' https://an1.com/7029-capcut-video-editors-apk.html',
    '> \u25c8 *Next page:* ' + prefix + cmd + ' capcut p:2',
    '',
    '\u25b7 _The APK is downloaded by the bot and sent as a file._'
  ].join('\n')
}

function resultsText(query, list, page, prefix, cmd) {
  var lines = [HEAD, '', section('RESULTS'), '> \u25c8 *Query:* ' + query + (page > 1 ? ' (page ' + page + ')' : '')]
  list.forEach(function (a, i) {
    lines.push('> \u2726 *' + (i + 1) + '.* ' + a.name + (a.developer ? ' - ' + a.developer : ''))
  })
  lines.push('')
  lines.push('\u25b7 _Send ' + prefix + cmd + ' <number> to download (valid for 15 minutes)_')
  return lines.join('\n')
}

function cardText(info, extra) {
  var lines = [HEAD, '', section('APP')]
  lines.push('> \u2726 *Name:* ' + (info.name || 'Unknown'))
  if (info.version) lines.push('> \u2726 *Version:* ' + info.version)
  if (info.developer) lines.push('> \u25c8 *Developer:* ' + info.developer)
  if (info.size) lines.push('> \u25c8 *Size:* ' + info.size)
  lines.push('> \u25c8 *Source:* an1.com')
  if (extra) lines.push(extra)
  return lines.join('\n')
}

function errText(msg) {
  return '\u3018 \u2715 \u3019 *Failed*\n> \u25c8 ' + msg
}

async function editText(conn, chat, key, text) {
  try {
    await conn.sendMessage(chat, { text: text, edit: key })
    return true
  } catch (err) {
    return false
  }
}

// ---------------------------------------------------------------- delivery

async function deliver(conn, m, target) {
  var quoted = { quoted: m.raw || m }
  var info = {
    id: target.id || '',
    url: target.url || '',
    name: target.name || '',
    developer: target.developer || '',
    image: target.image || '',
    version: '',
    size: '',
    dw: ''
  }

  if (info.url) {
    try {
      var a = await appInfo(info.url)
      Object.keys(a).forEach(function (k) { if (a[k]) info[k] = a[k] })
    } catch (err) {
      if (!info.id) throw err
    }
  }
  if (!info.dw) {
    if (!info.id) throw new Error('Could not find the download page for this app')
    info.dw = BASE + '/file_' + info.id + '-dw.html'
  }

  var dw = await dwFiles(info.dw, info.url || BASE + '/')
  if (!dw.urls.length) throw new Error('No download link found on the page (the site layout may have changed)')
  if (!info.name) info.name = dw.title.replace(/\.(apk|xapk|apks|zip)(\s+download page)?$/i, '').trim() || 'App'

  // info card with the app icon
  var card = cardText(info)
  var cardSent = false
  if (info.image) {
    try {
      await conn.sendMessage(m.chat, { image: { url: info.image }, caption: card }, quoted)
      cardSent = true
    } catch (err) {}
  }
  if (!cardSent) await conn.sendMessage(m.chat, { text: card }, quoted)

  fs.mkdirSync(TMP, { recursive: true })
  pruneTmp()

  var files = dw.urls.slice(0, 3)
  var sentCount = 0
  var status = await conn.sendMessage(m.chat, { text: '\u3018 \u23f3 \u3019 *Preparing*\n> \u25c8 Checking the file' }, quoted)
  var skey = status && status.key ? status.key : null

  for (var i = 0; i < files.length; i++) {
    var url = files[i]
    var extm = String(url).split('?')[0].match(/\.(apk|xapk|apks|zip|obb)$/i)
    var ext = extm ? extm[1].toLowerCase() : 'apk'
    var fname
    if (i === 0) {
      fname = /\.(apk|xapk|apks|zip)$/i.test(dw.title) ? dw.title : (info.name + (info.version ? ' ' + info.version : '') + '.' + ext)
    } else {
      var base = String(url).split('?')[0].split('/').pop() || ('file' + (i + 1) + '.' + ext)
      try { base = decodeURIComponent(base) } catch (err) {}
      fname = base
    }
    fname = safeName(fname)

    var pr = await probeSize(url)
    if (!pr.ok) throw new Error('The file server refused the request (HTTP ' + pr.status + ')')
    if (pr.total && pr.total > MAX_MB * 1048576) {
      throw new Error('File is ' + fmtMB(pr.total) + ', the limit is ' + MAX_MB + ' MB')
    }
    var free = freeBytes(TMP)
    if (pr.total && free && free < pr.total * 2.2) {
      throw new Error('Not enough disk space (' + fmtMB(free) + ' free, ' + fmtMB(pr.total) + ' needed)')
    }

    var dest = path.join(TMP, Date.now() + '_' + Math.floor(Math.random() * 100000) + '.' + ext)
    var prog = { bytes: 0 }
    var editFails = 0
    var timer = null
    if (skey) {
      timer = setInterval(function () {
        var p = pr.total ? prog.bytes / pr.total : 0
        var txt = '\u3018 \u23f3 \u3019 *Downloading*\n> \u25c8 *File:* ' + fname +
          '\n> \u25c8 ' + bar(p) + ' ' + Math.round(p * 100) + '% (' + fmtMB(prog.bytes) + (pr.total ? ' / ' + fmtMB(pr.total) : '') + ')'
        editText(conn, m.chat, skey, txt).then(function (ok) {
          if (!ok) {
            editFails++
            if (editFails >= 2 && timer) { clearInterval(timer); timer = null }
          }
        })
      }, 10000)
    }

    try {
      var size = await downloadFile(url, dest, pr.total, function (n) { prog.bytes = n })
      if (timer) { clearInterval(timer); timer = null }
      if (skey) {
        await editText(conn, m.chat, skey, '\u3018 \u23f3 \u3019 *Uploading to WhatsApp*\n> \u25c8 *File:* ' + fname + '\n> \u25c8 *Size:* ' + fmtMB(size))
      }
      var cap = '\u3018 \u2713 \u3019 *' + info.name + '*' +
        (info.version ? '\n> \u25c8 *Version:* ' + info.version : '') +
        '\n> \u25c8 *Size:* ' + fmtMB(size) +
        '\n\u25b7 _Scan any modded APK before installing it._'
      var mime = ext === 'apk' ? 'application/vnd.android.package-archive' : (ext === 'zip' ? 'application/zip' : 'application/octet-stream')
      await conn.sendMessage(m.chat, {
        document: { url: dest },
        mimetype: mime,
        fileName: fname,
        caption: cap
      }, quoted)
      sentCount++
    } finally {
      if (timer) { clearInterval(timer); timer = null }
      try { fs.unlinkSync(dest) } catch (err) {}
    }
  }

  if (skey) {
    await editText(conn, m.chat, skey, '\u3018 \u2713 \u3019 *Done*\n> \u25c8 Files sent: ' + sentCount)
  }
  return sentCount
}

// ---------------------------------------------------------------- command

var handler = async function (m, ctx) {
  var conn = ctx.conn
  var prefix = ctx.usedPrefix || '.'
  var cmd = ctx.command || 'an1'
  var text = queryFrom(ctx, m)

  if (!text) {
    m.skipLimit = true
    return m.reply(helpText(prefix, cmd))
  }

  var page = 1
  var pm = text.match(/(?:^|\s)p:(\d{1,2})(?=\s|$)/i)
  if (pm) {
    page = Math.max(1, parseInt(pm[1], 10))
    text = text.replace(pm[0], ' ').trim()
  }
  var sessKey = String(m.chat) + '|' + String(m.sender)

  var uid = String(m.sender || m.chat)
  if (busy.has(uid)) {
    m.skipLimit = true
    return m.reply('\u3018 \u26a0 \u3019 *Busy*\n> \u25c8 Your previous download is still running')
  }

  busy.add(uid)
  var counted = false
  var sentCount = 0

  try {
    await react(m, '\ud83d\udd0e')
    var target = null
    var urlM = text.match(/https?:\/\/[^\s]+/i)

    if (urlM) {
      if (!/^https?:\/\/(www\.)?an1\.(com|co)\//i.test(urlM[0])) throw new Error('Send an an1.com link or an app name')
      var u = urlM[0]
      var idm = u.match(/\/(?:file_)?(\d+)[-_]/)
      target = { url: u, id: idm ? idm[1] : '' }
      if (/\/file_\d+/i.test(u)) target = { id: idm ? idm[1] : '', url: '' }
    } else if (/^\d{1,2}$/.test(text)) {
      var sess = sessions.get(sessKey)
      if (!sess || Date.now() - sess.at > SESSION_TTL) {
        throw new Error('No recent search. Search first: ' + prefix + cmd + ' <name>')
      }
      var pick = sess.list[parseInt(text, 10) - 1]
      if (!pick) throw new Error('Pick a number between 1 and ' + sess.list.length)
      target = pick
    } else if (/^\d{3,7}$/.test(text)) {
      target = { id: text, url: '' }
    } else {
      var query = text.slice(0, 80)
      var list = await searchApps(query, page)
      if (!list.length) throw new Error('No results for "' + query + '"')
      if (list.length === 1 && page === 1) {
        target = list[0]
      } else {
        sessions.set(sessKey, { list: list, at: Date.now() })
        m.skipLimit = true
        await m.reply(resultsText(query, list, page, prefix, cmd))
        await react(m, '\u2705')
        return
      }
    }

    if (active >= MAX_PARALLEL) {
      m.skipLimit = true
      throw new Error('Too many downloads right now, try again in a minute')
    }
    active++
    counted = true
    await react(m, '\u2b07\ufe0f')
    sentCount = await deliver(conn, m, target)
    await react(m, '\u2705')
  } catch (err) {
    var msg = String(err && err.message ? err.message : err)
    if (!sentCount) m.skipLimit = true
    await react(m, '\u274c')
    try { await m.reply(errText(msg)) } catch (e2) {}
  } finally {
    if (counted) active = Math.max(0, active - 1)
    busy.delete(uid)
  }
}

handler.help = ['an1 <app name or link>']
handler.tags = ['downloader']
handler.command = COMMANDS
handler.limit = true
handler.cooldown = 6000

export default handler