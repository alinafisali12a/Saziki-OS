// plugins/spotifydl.js
// Spotify downloader: reads Spotify metadata, matches the audio on YouTube (SoundCloud fallback),
// tags it with ffmpeg and sends it as a FILE (document), not as audio.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'
import { ensureYtDlp } from '../lib/installer.js'

var ROOT = process.cwd()
var CACHE_DIR = process.env.SPOTIFYDL_CACHE ? path.resolve(process.env.SPOTIFYDL_CACHE) : path.join(ROOT, 'database', 'spotify-cache')
var CACHE_MAX = parseInt(process.env.SPOTIFYDL_CACHE_MAX || '40', 10) || 40
var MAX_SEC = parseInt(process.env.SPOTIFYDL_MAX_SEC || '900', 10) || 900
var MAX_LIST = parseInt(process.env.SPOTIFYDL_MAX_LIST || '10', 10) || 10
var QUALITY = /^[0-9]$/.test(String(process.env.SPOTIFYDL_QUALITY || '')) ? String(process.env.SPOTIFYDL_QUALITY) : '2'
var MAX_PARALLEL = 2
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

var active = 0
var busyUsers = new Set()
var updateTried = false

// ---------------------------------------------------------------- generic helpers

function run(cmd, args, timeoutMs) {
  return new Promise(function (resolve) {
    var out = ''
    var err = ''
    var done = false
    var child
    var timer = null
    function fin(code) {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve({ code: code, out: out, err: err })
    }
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return resolve({ code: -1, out: '', err: String(e && e.message ? e.message : e) })
    }
    timer = setTimeout(function () {
      err += '\nTimed out'
      try { child.kill('SIGKILL') } catch (e2) {}
      fin(-2)
    }, timeoutMs || 120000)
    child.stdout.on('data', function (d) {
      out += d
      if (out.length > 4000000) out = out.slice(-2000000)
    })
    child.stderr.on('data', function (d) {
      err += d
      if (err.length > 200000) err = err.slice(-100000)
    })
    child.on('error', function (e) {
      err += String(e && e.message ? e.message : e)
      fin(-1)
    })
    child.on('close', function (code) { fin(code) })
  })
}

async function fetchT(url, opts, ms) {
  var ctl = new AbortController()
  var t = setTimeout(function () { ctl.abort() }, ms || 20000)
  try {
    var o = Object.assign({}, opts || {})
    o.signal = ctl.signal
    o.headers = Object.assign({ 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, o.headers || {})
    return await fetch(url, o)
  } finally {
    clearTimeout(t)
  }
}

async function fetchBuf(url, ms) {
  try {
    var res = await fetchT(url, {}, ms || 20000)
    if (!res.ok) return null
    return Buffer.from(await res.arrayBuffer())
  } catch (err) {
    return null
  }
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u0600-\u06ff ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function decodeEnt(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function safeName(s) {
  var n = String(s || 'track').replace(/[\\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim()
  return n.slice(0, 100) || 'track'
}

function fmtTime(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0))
  var m = Math.floor(sec / 60)
  var s = sec % 60
  return m + ':' + (s < 10 ? '0' : '') + s
}

function exists(f) {
  try { return fs.existsSync(f) && fs.statSync(f).size > 0 } catch (err) { return false }
}

function safeDecode(s) {
  try { return decodeURIComponent(s) } catch (err) { return s }
}

async function react(m, emoji) {
  try { if (m && typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

// ---------------------------------------------------------------- yt-dlp helpers

function findCookieFile() {
  var list = []
  if (process.env.YTDLP_COOKIES) list.push(path.resolve(process.env.YTDLP_COOKIES))
  list.push(path.join(ROOT, 'database', 'youtube-cookies.txt'))
  list.push(path.join(ROOT, 'cookies.txt'))
  for (var i = 0; i < list.length; i++) {
    try {
      if (fs.existsSync(list[i]) && fs.statSync(list[i]).size > 50) return list[i]
    } catch (err) {}
  }
  return ''
}

function extraArgs() {
  var a = []
  var ck = findCookieFile()
  if (ck) a.push('--cookies', ck)
  if (process.env.YTDLP_YT_CLIENTS) a.push('--extractor-args', 'youtube:player_client=' + process.env.YTDLP_YT_CLIENTS)
  if (process.env.YTDLP_PROXY) a.push('--proxy', process.env.YTDLP_PROXY)
  return a
}

function lastError(text) {
  var lines = String(text || '').split(/\r?\n/).map(function (l) { return l.trim() }).filter(Boolean)
  var errs = lines.filter(function (l) { return /ERROR/i.test(l) })
  var pick = errs.length ? errs[errs.length - 1] : (lines[lines.length - 1] || '')
  return pick.slice(0, 300)
}

async function getBin() {
  var r = await ensureYtDlp()
  if (typeof r === 'string' && r) return r
  if (r && (r.path || r.bin || r.file)) return r.path || r.bin || r.file
  return path.join(ROOT, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
}

function ffmpegBin() {
  return process.env.FFMPEG_PATH || 'ffmpeg'
}

// ---------------------------------------------------------------- audio download (multi-attempt)

function ytAttempts() {
  var ck = findCookieFile()
  var proxy = process.env.YTDLP_PROXY ? ['--proxy', process.env.YTDLP_PROXY] : []
  var withCk = ck ? ['--cookies', ck].concat(proxy) : proxy.slice()
  return [
    extraArgs(),
    extraArgs().concat(['--js-runtimes', 'node']),
    extraArgs().concat(['--js-runtimes', 'node', '--remote-components', 'ejs:github']),
    withCk.concat(['--extractor-args', 'youtube:player_client=tv,web_safari', '--js-runtimes', 'node']),
    proxy.concat(['--extractor-args', 'youtube:player_client=android_vr,web_safari'])
  ]
}

async function downloadAudio(bin, url, work) {
  var isYt = /youtu/i.test(url)
  var attempts = isYt ? ytAttempts() : [extraArgs()]
  var file = path.join(work, 'audio.mp3')
  var allErr = ''
  var sawBot = false

  for (var round = 0; round < 2; round++) {
    var fatal = false
    for (var i = 0; i < attempts.length; i++) {
      var args = [
        '-f', 'bestaudio/best',
        '-x', '--audio-format', 'mp3', '--audio-quality', QUALITY,
        '--no-playlist', '--no-warnings', '--no-progress',
        '-o', path.join(work, 'audio.%(ext)s'), url
      ]
      if (process.env.FFMPEG_PATH) args.push('--ffmpeg-location', process.env.FFMPEG_PATH)
      args = args.concat(attempts[i])
      var res = await run(bin, args, 3 * 60 * 1000)
      var ok = false
      try { ok = fs.existsSync(file) && fs.statSync(file).size > 10000 } catch (err) {}
      if (ok) return file
      var e = String(res.err || '')
      if (/no such option|unrecognized arguments/i.test(e)) continue
      allErr = lastError(e)
      if (/Sign in to confirm|not a bot/i.test(e)) sawBot = true
      if (/private video|has been removed|copyright|members-only|video unavailable/i.test(e) && !/format/i.test(e)) { fatal = true; break }
    }
    if (fatal) break
    if (round === 0 && isYt && /format is not available/i.test(allErr) && !updateTried) {
      updateTried = true
      await run(bin, ['-U'], 90000)
      continue
    }
    break
  }

  if (sawBot) {
    throw new Error(findCookieFile()
      ? 'YouTube rejected the cookies in use (export fresh cookies from a private window)'
      : 'YouTube blocked this server and no cookies file was found')
  }
  throw new Error(allErr || 'download failed')
}

// ---------------------------------------------------------------- Spotify metadata

function bestImage(list) {
  if (!Array.isArray(list) || !list.length) return ''
  var best = null
  var bw = -1
  list.forEach(function (im) {
    var w = Number((im && (im.width || im.maxWidth)) || 0)
    if (im && im.url && w >= bw) { best = im; bw = w }
  })
  return best ? best.url : ''
}

function toSeconds(d) {
  d = Number(d) || 0
  if (!d) return 0
  return d > 3000 ? Math.round(d / 1000) : Math.round(d)
}

function parseRef(s) {
  var m = String(s || '').match(/(track|album|playlist)[\/:]([A-Za-z0-9]{10,32})/i)
  return m ? { type: m[1].toLowerCase(), id: m[2] } : null
}

async function embedEntity(type, id) {
  try {
    var res = await fetchT('https://open.spotify.com/embed/' + type + '/' + id, {}, 20000)
    if (!res.ok) return null
    var html = await res.text()
    var mm = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)
    if (!mm) return null
    var j = JSON.parse(mm[1])
    var d = j && j.props && j.props.pageProps && j.props.pageProps.state && j.props.pageProps.state.data
    if (!d) return null
    return d.entity || d
  } catch (err) {
    return null
  }
}

function metaFromEntity(e, id) {
  var title = e.title || e.name || ''
  var artist = e.subtitle || ''
  if (!artist && Array.isArray(e.artists)) {
    artist = e.artists.map(function (a) { return a && a.name }).filter(Boolean).join(', ')
  }
  var cover = bestImage(e.coverArt && e.coverArt.sources) ||
    bestImage(e.visualIdentity && e.visualIdentity.image) ||
    bestImage(e.images) ||
    bestImage(e.album && e.album.images)
  return {
    id: id || '',
    title: String(title).trim(),
    artist: String(artist).trim(),
    album: (e.album && e.album.name) ? String(e.album.name) : '',
    durationSec: toSeconds(e.duration || e.durationMs || e.duration_ms),
    cover: cover
  }
}

function metaTag(html, prop) {
  var re1 = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']*)["\']', 'i')
  var re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + prop + '["\']', 'i')
  var a = html.match(re1) || html.match(re2)
  return a ? decodeEnt(a[1]) : ''
}

async function ogMeta(type, id) {
  try {
    var res = await fetchT('https://open.spotify.com/' + type + '/' + id, {}, 20000)
    if (!res.ok) return null
    var html = await res.text()
    var title = metaTag(html, 'og:title')
    var desc = metaTag(html, 'og:description')
    var image = metaTag(html, 'og:image')
    if (!title) return null
    var parts = desc.split(/\s*\u00b7\s*/)
    var artist = parts[0] || ''
    if (/^(song|track)$/i.test(artist) && parts[1]) artist = parts[1]
    return { id: id, title: title.trim(), artist: artist.trim(), album: '', durationSec: 0, cover: image }
  } catch (err) {
    return null
  }
}

async function getTrackMeta(id) {
  var e = await embedEntity('track', id)
  var meta = e ? metaFromEntity(e, id) : null
  if (!meta || !meta.title) meta = await ogMeta('track', id)
  return meta
}

async function getList(type, id, n) {
  var e = await embedEntity(type, id)
  if (!e || !Array.isArray(e.trackList) || !e.trackList.length) {
    throw new Error('Could not read this Spotify ' + type + ' (it must be public)')
  }
  var listCover = bestImage(e.coverArt && e.coverArt.sources) ||
    bestImage(e.visualIdentity && e.visualIdentity.image) ||
    bestImage(e.images)
  var label = String(e.title || e.name || type)
  var tracks = []
  e.trackList.forEach(function (t) {
    if (tracks.length >= n || !t) return
    var tid = ''
    var um = String(t.uri || '').match(/track:([A-Za-z0-9]+)/)
    if (um) tid = um[1]
    var title = String(t.title || t.name || '').trim()
    if (!title) return
    tracks.push({
      id: tid,
      title: title,
      artist: String(t.subtitle || '').trim(),
      album: type === 'album' ? label : '',
      durationSec: toSeconds(t.duration),
      cover: listCover,
      enrich: type === 'playlist'
    })
  })
  return { label: label, type: type, tracks: tracks }
}

async function resolveShort(url) {
  try {
    var res = await fetchT(url, { redirect: 'follow' }, 20000)
    var ref = parseRef(res.url)
    if (ref) return ref
    var body = await res.text()
    return parseRef(body) || parseRef(safeDecode(body))
  } catch (err) {
    return null
  }
}

async function resolveInput(text) {
  var n = 5
  var mm = text.match(/(?:^|\s)n:(\d{1,2})(?=\s|$)/i)
  if (mm) {
    n = Math.min(Math.max(parseInt(mm[1], 10), 1), MAX_LIST)
    text = text.replace(mm[0], ' ').trim()
  }
  var urlM = text.match(/https?:\/\/[^\s]+/i)
  var uriM = text.match(/spotify:(track|album|playlist):([A-Za-z0-9]+)/i)
  var ref = null

  if (uriM) {
    ref = { type: uriM[1].toLowerCase(), id: uriM[2] }
  } else if (urlM) {
    var u = urlM[0]
    if (!/spotify|tospotify/i.test(u)) throw new Error('Send a Spotify link or type: artist - title')
    ref = parseRef(u)
    if (!ref) ref = await resolveShort(u)
    if (!ref) throw new Error('Could not read this Spotify link')
  }

  if (ref) {
    if (ref.type === 'track') {
      var meta = await getTrackMeta(ref.id)
      if (!meta || !meta.title) throw new Error('Could not read this Spotify track')
      return { label: meta.title, type: 'track', tracks: [meta] }
    }
    return await getList(ref.type, ref.id, n)
  }

  // free text: "artist - title" or just a title
  var clean = text.replace(/\s+/g, ' ').trim()
  var artist = ''
  var title = clean
  var idx = clean.indexOf(' - ')
  if (idx > 0) {
    artist = clean.slice(0, idx).trim()
    title = clean.slice(idx + 3).trim()
  }
  if (!title) throw new Error('Type the song name')
  return { label: clean, type: 'track', tracks: [{ id: '', title: title, artist: artist, album: '', durationSec: 0, cover: '' }] }
}

// ---------------------------------------------------------------- search and ranking

var BAD_WORDS = ['live', 'cover', 'remix', 'karaoke', 'slowed', 'nightcore', 'sped up', 'reverb', 'instrumental', '8d', 'bass boosted']

function hasWord(hay, w) {
  return (' ' + hay + ' ').indexOf(' ' + w + ' ') !== -1
}

function scoreCandidate(c, meta) {
  var t = norm(c.title)
  var ch = norm(c.channel)
  var wantT = norm(meta.title)
  var wantA = norm(String(meta.artist || '').split(',')[0])
  var s = 0

  if (wantT && t.indexOf(wantT) !== -1) {
    s += 40
  } else if (wantT) {
    var toks = wantT.split(' ').filter(Boolean)
    var hit = 0
    toks.forEach(function (k) { if (t.indexOf(k) !== -1) hit++ })
    if (toks.length) s += Math.round(30 * hit / toks.length)
  }
  if (wantA && (t.indexOf(wantA) !== -1 || ch.indexOf(wantA) !== -1)) s += 25
  if (/ topic$/.test(ch)) s += 20
  if (t.indexOf('official audio') !== -1) s += 8

  BAD_WORDS.forEach(function (w) {
    if (hasWord(t, w) && !hasWord(wantT, w)) s -= 40
  })

  if (meta.durationSec && c.duration) {
    var diff = Math.abs(meta.durationSec - c.duration)
    if (diff <= 3) s += 30
    else if (diff <= 8) s += 20
    else if (diff <= 15) s += 8
    else s -= 60
  }
  if (c.duration && c.duration > MAX_SEC) s -= 200
  return s
}

function rank(list, meta) {
  list.forEach(function (c) { c.score = scoreCandidate(c, meta) })
  list.sort(function (a, b) { return b.score - a.score })
  var good = list.filter(function (c) {
    if (c.score < -50) return false
    if (meta.durationSec && c.duration) return Math.abs(meta.durationSec - c.duration) <= 15
    return true
  })
  if (good.length) return good
  return list.filter(function (c) { return c.score > -50 }).slice(0, 2)
}

async function findCandidates(bin, meta) {
  var q = ((meta.artist ? meta.artist + ' ' : '') + meta.title).replace(/\s+/g, ' ').trim()
  var providers = [
    { src: 'youtube', prefix: 'ytsearch6:', query: q + ' audio' },
    { src: 'soundcloud', prefix: 'scsearch5:', query: q }
  ]
  var all = []
  var lastErr = ''

  for (var pi = 0; pi < providers.length; pi++) {
    var p = providers[pi]
    var args = ['-j', '--flat-playlist', '--no-warnings', '--socket-timeout', '20']
      .concat(extraArgs())
      .concat([p.prefix + p.query])
    var res = await run(bin, args, 60000)
    var lines = String(res.out || '').split(/\r?\n/).filter(Boolean)
    var got = 0
    lines.forEach(function (line) {
      var e = null
      try { e = JSON.parse(line) } catch (err) { e = null }
      if (!e) return
      var url = ''
      if (p.src === 'youtube') url = e.id ? 'https://www.youtube.com/watch?v=' + e.id : (e.url || '')
      else url = e.url || e.webpage_url || ''
      if (!url) return
      all.push({
        src: p.src,
        url: url,
        title: String(e.title || ''),
        channel: String(e.channel || e.uploader || ''),
        duration: Number(e.duration) || 0
      })
      got++
    })
    if (!got) lastErr = lastError(res.err) || lastErr
  }

  var seen = {}
  var uniq = all.filter(function (c) {
    if (seen[c.url]) return false
    seen[c.url] = true
    return true
  })
  var ytList = rank(uniq.filter(function (c) { return c.src === 'youtube' }), meta).slice(0, 3)
  var scList = rank(uniq.filter(function (c) { return c.src !== 'youtube' }), meta).slice(0, 2)
  return { list: ytList.concat(scList), err: lastErr }
}

// ---------------------------------------------------------------- tagging with ffmpeg

async function tagAudio(raw, meta, work) {
  var ff = ffmpegBin()
  var out = path.join(work, 'tagged.mp3')
  var thumb = null
  var coverFile = ''

  if (meta.cover) {
    var buf = await fetchBuf(meta.cover, 20000)
    if (buf && buf.length > 500) {
      var rawc = path.join(work, 'cover_raw')
      try { fs.writeFileSync(rawc, buf) } catch (err) {}
      var cv = path.join(work, 'cover.jpg')
      await run(ff, ['-y', '-i', rawc, '-vf', 'scale=640:640:force_original_aspect_ratio=increase,crop=640:640', '-q:v', '3', cv], 30000)
      if (exists(cv)) coverFile = cv
      var tb = path.join(work, 'thumb.jpg')
      await run(ff, ['-y', '-i', rawc, '-vf', 'scale=200:200:force_original_aspect_ratio=increase,crop=200:200', '-q:v', '5', tb], 30000)
      if (exists(tb)) {
        try { thumb = fs.readFileSync(tb) } catch (err) {}
      }
    }
  }

  var args = ['-y', '-i', raw]
  if (coverFile) args.push('-i', coverFile)
  args.push('-map', '0:a')
  if (coverFile) args.push('-map', '1:0')
  args.push('-c', 'copy', '-id3v2_version', '3')
  args.push('-metadata', 'title=' + meta.title)
  if (meta.artist) args.push('-metadata', 'artist=' + meta.artist)
  if (meta.album) args.push('-metadata', 'album=' + meta.album)
  if (coverFile) args.push('-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)')
  args.push(out)

  await run(ff, args, 60000)
  try {
    if (fs.existsSync(out) && fs.statSync(out).size > 10000) return { file: out, thumb: thumb }
  } catch (err) {}
  return { file: raw, thumb: thumb }
}

// ---------------------------------------------------------------- cache

function cacheKey(meta) {
  return crypto.createHash('sha1').update(norm(meta.artist) + '|' + norm(meta.title) + '|' + QUALITY).digest('hex').slice(0, 20)
}

function cacheGet(key) {
  var f = path.join(CACHE_DIR, key + '.mp3')
  var j = path.join(CACHE_DIR, key + '.json')
  try {
    if (fs.existsSync(f) && fs.statSync(f).size > 10000) {
      var info = {}
      try { info = JSON.parse(fs.readFileSync(j, 'utf8')) } catch (err) {}
      try { fs.utimesSync(f, new Date(), new Date()) } catch (err) {}
      return {
        buf: fs.readFileSync(f),
        thumb: info.thumb ? Buffer.from(info.thumb, 'base64') : null,
        source: info.source || 'cache'
      }
    }
  } catch (err) {}
  return null
}

function cachePut(key, file, thumb, source) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.copyFileSync(file, path.join(CACHE_DIR, key + '.mp3'))
    fs.writeFileSync(path.join(CACHE_DIR, key + '.json'), JSON.stringify({
      source: source,
      thumb: thumb ? thumb.toString('base64') : ''
    }))
  } catch (err) {}
}

function pruneCache() {
  try {
    if (!fs.existsSync(CACHE_DIR)) return
    var now = Date.now()
    var files = []
    fs.readdirSync(CACHE_DIR).forEach(function (n) {
      var p = path.join(CACHE_DIR, n)
      try {
        var st = fs.statSync(p)
        if (n.indexOf('work_') === 0) {
          if (now - st.mtimeMs > 2 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true })
        } else if (/\.mp3$/.test(n)) {
          files.push({ name: n, mtime: st.mtimeMs })
        }
      } catch (err) {}
    })
    files.sort(function (a, b) { return b.mtime - a.mtime })
    files.slice(CACHE_MAX).forEach(function (f) {
      try { fs.unlinkSync(path.join(CACHE_DIR, f.name)) } catch (err) {}
      try { fs.unlinkSync(path.join(CACHE_DIR, f.name.replace(/\.mp3$/, '.json'))) } catch (err) {}
    })
  } catch (err) {}
}

// ---------------------------------------------------------------- one track: find, download, tag

function cleanAudioFiles(work) {
  try {
    fs.readdirSync(work).forEach(function (n) {
      if (n.indexOf('audio.') === 0) {
        try { fs.unlinkSync(path.join(work, n)) } catch (err) {}
      }
    })
  } catch (err) {}
}

async function fetchTrack(bin, meta) {
  if (meta.durationSec && meta.durationSec > MAX_SEC) {
    throw new Error('Track is longer than the limit (' + fmtTime(MAX_SEC) + ')')
  }
  var key = cacheKey(meta)
  var hit = cacheGet(key)
  if (hit) return { buf: hit.buf, thumb: hit.thumb, source: hit.source, cached: true }

  var found = await findCandidates(bin, meta)
  if (!found.list.length) {
    throw new Error(found.err ? 'No match found: ' + found.err : 'No match found for this track')
  }

  fs.mkdirSync(CACHE_DIR, { recursive: true })
  var work = path.join(CACHE_DIR, 'work_' + Date.now() + '_' + Math.floor(Math.random() * 1000000))
  fs.mkdirSync(work, { recursive: true })

  try {
    var file = ''
    var src = ''
    var lastErr = ''
    var skipYt = false

    for (var i = 0; i < found.list.length; i++) {
      var c = found.list[i]
      if (c.src === 'youtube' && skipYt) continue
      cleanAudioFiles(work)
      try {
        file = await downloadAudio(bin, c.url, work)
        src = c.src
        break
      } catch (err) {
        lastErr = err && err.message ? err.message : String(err)
        if (c.src === 'youtube' && /format is not available|rejected the cookies|blocked this server/i.test(lastErr)) skipYt = true
      }
    }
    if (!file) throw new Error('Audio download failed: ' + lastErr)

    var tagged = await tagAudio(file, meta, work)
    var buf = fs.readFileSync(tagged.file)
    var srcName = src === 'youtube' ? 'YouTube' : 'SoundCloud'
    cachePut(key, tagged.file, tagged.thumb, srcName)
    pruneCache()
    return { buf: buf, thumb: tagged.thumb, source: srcName, cached: false }
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }) } catch (err) {}
  }
}

// ---------------------------------------------------------------- sending

function card(meta, r) {
  var lines = []
  lines.push('\u2318 *\ud835\uddac\ud835\udda7\ud835\uddae\ud835\uddb3\ud835\udda8\ud835\uddb5\ud835\uddb8 \ud835\uddd7\ud835\uddae\ud835\uddb6\ud835\uddad\ud835\uddab\ud835\uddae\ud835\udda0\ud835\uddd7* \u2318')
  lines.push('')
  lines.push('\u2726 *TRACK*')
  lines.push('> \u2726 *Title:* ' + meta.title)
  if (meta.artist) lines.push('> \u2726 *Artist:* ' + meta.artist)
  if (meta.album) lines.push('> \u25c8 *Album:* ' + meta.album)
  if (meta.durationSec) lines.push('> \u25c8 *Duration:* ' + fmtTime(meta.durationSec))
  lines.push('> \u25c8 *Source:* ' + r.source + (r.cached ? ' (cache)' : ''))
  lines.push('> \u25c8 *Size:* ' + (r.buf.length / 1048576).toFixed(1) + ' MB')
  lines.push('')
  lines.push('\u25b7 _Sent as a file. Matched audio, not the original Spotify stream._')
  return lines.join('\n')
}

async function sendTrack(conn, m, meta, r) {
  var fileName = safeName(meta.artist ? meta.artist + ' - ' + meta.title : meta.title) + '.mp3'
  var content = {
    document: r.buf,
    mimetype: 'audio/mpeg',
    fileName: fileName,
    caption: card(meta, r)
  }
  if (r.thumb) content.jpegThumbnail = r.thumb
  var opts = { quoted: m.raw || m }
  try {
    await conn.sendMessage(m.chat, content, opts)
  } catch (err) {
    if (!r.thumb) throw err
    delete content.jpegThumbnail
    await conn.sendMessage(m.chat, content, opts)
  }
}

function helpText(prefix, cmd) {
  return [
    '\u2318 *\ud835\uddac\ud835\udda7\ud835\uddae\ud835\uddb3\ud835\udda8\ud835\uddb5\ud835\uddb8 \ud835\uddd7\ud835\uddae\ud835\uddb6\ud835\uddad\ud835\uddab\ud835\uddae\ud835\udda0\ud835\uddd7* \u2318',
    '',
    '\u2726 *USAGE*',
    '> \u2726 *Track link:* ' + prefix + cmd + ' https://open.spotify.com/track/...',
    '> \u2726 *By name:* ' + prefix + cmd + ' Mashrou Leila - Lil Watan',
    '> \u25c8 *Album or playlist:* ' + prefix + cmd + ' <link> n:5 (max ' + MAX_LIST + ')',
    '',
    '\u25b7 _The song is delivered as a file with tags and cover._'
  ].join('\n')
}

function errText(msg) {
  return '\u3018 \u2715 \u3019 *Download failed*\n> \u25c8 ' + msg
}

// ---------------------------------------------------------------- command

var handler = async function (m, ctx) {
  var conn = ctx.conn
  var prefix = ctx.usedPrefix || '.'
  var cmd = ctx.command || 'spotify'
  var text = String(ctx.text || (ctx.args || []).join(' ') || '').trim()
  if (!text && m.quoted) text = String(m.quoted.text || m.quoted.body || m.quoted.caption || '').trim()

  if (!text) {
    m.skipLimit = true
    return m.reply(helpText(prefix, cmd))
  }

  var uid = String(m.sender || m.chat)
  if (busyUsers.has(uid)) {
    m.skipLimit = true
    return m.reply('\u3018 \u26a0 \u3019 *Busy*\n> \u25c8 Your previous download is still running')
  }
  if (active >= MAX_PARALLEL) {
    m.skipLimit = true
    return m.reply('\u3018 \u26a0 \u3019 *Busy*\n> \u25c8 Too many downloads right now, try again in a minute')
  }

  busyUsers.add(uid)
  active++
  var okCount = 0

  try {
    await react(m, '\ud83d\udd0e')
    pruneCache()

    var input = await resolveInput(text)
    var bin = await getBin()

    if (input.type === 'track') {
      var one = input.tracks[0]
      await m.reply('\u3018 \u23f3 \u3019 *Working*\n> \u25c8 ' + (one.artist ? one.artist + ' - ' : '') + one.title)
      await react(m, '\u2b07\ufe0f')
      var r = await fetchTrack(bin, one)
      await sendTrack(conn, m, one, r)
      okCount = 1
    } else {
      await m.reply('\u3018 \u23f3 \u3019 *Working*\n> \u25c8 ' + input.type + ': ' + input.label + '\n> \u25c8 Tracks: ' + input.tracks.length)
      await react(m, '\u2b07\ufe0f')
      var fails = []
      for (var i = 0; i < input.tracks.length; i++) {
        var meta = input.tracks[i]
        try {
          if (meta.enrich && meta.id) {
            try {
              var full = await getTrackMeta(meta.id)
              if (full && full.title) {
                meta.cover = full.cover || meta.cover
                meta.album = full.album || meta.album
                meta.durationSec = meta.durationSec || full.durationSec
              }
            } catch (err) {}
          }
          var rr = await fetchTrack(bin, meta)
          await sendTrack(conn, m, meta, rr)
          okCount++
        } catch (err) {
          fails.push(meta.title + ': ' + String(err && err.message ? err.message : err).slice(0, 120))
        }
      }
      var sum = '\u3018 \u25c8 \u3019 *Done*\n> \u25c8 Sent: ' + okCount + '/' + input.tracks.length
      if (fails.length) sum += '\n> \u25c8 Failed: ' + fails.join('; ').slice(0, 600)
      await m.reply(sum)
      if (!okCount) throw new Error(fails[0] || 'No track could be downloaded')
    }
    await react(m, '\u2705')
  } catch (err) {
    var msg = String(err && err.message ? err.message : err)
    if (!okCount) m.skipLimit = true
    await react(m, '\u274c')
    try { await m.reply(errText(msg)) } catch (e2) {}
  } finally {
    active = Math.max(0, active - 1)
    busyUsers.delete(uid)
  }
}

handler.help = ['spotify <link or artist - title>']
handler.tags = ['downloader']
handler.command = ['spotify', 'spdl', 'spotifydl', 'spmp3']
handler.limit = true
handler.cooldown = 8000

export default handler