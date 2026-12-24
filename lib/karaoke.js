/**
 * lib/karaoke.js
 * Karaoke renderer: lrclib synced lyrics + yt-dlp audio + ffmpeg (ASS karaoke).
 * Exports: parseLrc, renderKaraoke, cacheInfo, clearCache
 *
 * Env: KARAOKE_CACHE, KARAOKE_CACHE_MAX, KARAOKE_MAX_SEC, KARAOKE_FONT,
 *      KARAOKE_FONTS_DIR, FFMPEG_PATH, YTDLP_COOKIES, YTDLP_YT_CLIENTS, YTDLP_PROXY
 */
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import axios from 'axios'
import { ensureYtDlp } from './installer.js'

var ROOT = process.cwd()
var CACHE_DIR = process.env.KARAOKE_CACHE || path.join(ROOT, 'database', 'karaoke-cache')
var CACHE_MAX = Math.max(3, parseInt(process.env.KARAOKE_CACHE_MAX || '20', 10) || 20)
var MAX_SEC = Math.max(60, parseInt(process.env.KARAOKE_MAX_SEC || '480', 10) || 480)
var FONT = String(process.env.KARAOKE_FONT || 'DejaVu Sans').replace(/[,\r\n]/g, ' ').trim() || 'DejaVu Sans'
var FONTS_DIR = process.env.KARAOKE_FONTS_DIR || path.join(ROOT, 'assets', 'fonts')
var FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
var MAX_DIFF = 25
var CACHE_VER = 'v2'
var SIZES = { 360: 640, 480: 854, 720: 1280 }
var UA = 'SazikiBot/1.0 (karaoke)'

var assChecked = null

/* ------------------------------------------------------------------ */
/* process helper                                                      */
/* ------------------------------------------------------------------ */

function run(cmd, args, opts) {
  opts = opts || {}
  return new Promise(function (resolve) {
    var out = ''
    var err = ''
    var done = false
    var timer = null
    var child = null
    function finish(code) {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve({ code: code, out: out, err: err })
    }
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      err = String(e && e.message ? e.message : e)
      return finish(-1)
    }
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
      finish(-1)
    })
    child.on('close', function (code) { finish(code) })
    if (opts.timeout) {
      timer = setTimeout(function () {
        err += '\nTimed out'
        try { child.kill('SIGKILL') } catch (e) {}
        finish(-2)
      }, opts.timeout)
    }
  })
}

function errLine(text) {
  var lines = String(text || '').split('\n').map(function (l) { return l.trim() }).filter(Boolean)
  var errs = lines.filter(function (l) { return /ERROR/.test(l) })
  var pick = errs.length ? errs[errs.length - 1] : (lines[lines.length - 1] || 'unknown error')
  return pick.slice(0, 300)
}

/* ------------------------------------------------------------------ */
/* yt-dlp helpers                                                      */
/* ------------------------------------------------------------------ */

function findCookieFile() {
  var candidates = [
    process.env.YTDLP_COOKIES,
    path.join(ROOT, 'database', 'youtube-cookies.txt'),
    path.join(ROOT, 'cookies.txt')
  ]
  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i]
    if (!c) continue
    try {
      if (fs.existsSync(c) && fs.statSync(c).size > 50) return c
    } catch (err) {}
  }
  return ''
}

function ytdlpExtraArgs() {
  var args = []
  var cookieFile = findCookieFile()
  if (cookieFile) args.push('--cookies', cookieFile)
  var clients = process.env.YTDLP_YT_CLIENTS || ''
  if (clients) args.push('--extractor-args', 'youtube:player_client=' + clients)
  if (process.env.YTDLP_PROXY) args.push('--proxy', process.env.YTDLP_PROXY)
  return args
}

async function resolveYtDlp() {
  var r = null
  try { r = await ensureYtDlp() } catch (err) { r = null }
  if (typeof r === 'string' && r) return r
  if (r && typeof r === 'object') {
    var c = r.path || r.bin || r.binary || r.file || r.ytdlp || r.ytDlp || r.executable
    if (typeof c === 'string' && c) return c
  }
  return 'yt-dlp'
}

function entryUrl(e) {
  if (e.url && /^https?:\/\//i.test(e.url)) return e.url
  if (e.webpage_url && /^https?:\/\//i.test(e.webpage_url)) return e.webpage_url
  if (e.id) return 'https://www.youtube.com/watch?v=' + e.id
  return ''
}

async function searchEntries(bin, prefix, count, query) {
  var args = [prefix + count + ':' + query, '--flat-playlist', '--dump-json', '--no-warnings']
    .concat(ytdlpExtraArgs())
  var res = await run(bin, args, { timeout: 60000 })
  var list = []
  String(res.out || '').split('\n').forEach(function (line) {
    line = line.trim()
    if (!line) return
    try {
      var e = JSON.parse(line)
      var d = Number(e.duration)
      var url = entryUrl(e)
      if (!url || !(d > 0) || d > MAX_SEC) return
      list.push({ id: String(e.id || ''), title: String(e.title || ''), duration: d, url: url })
    } catch (err) {}
  })
  if (!list.length && res.code !== 0) throw new Error(errLine(res.err))
  return list
}

async function downloadAudio(bin, url, workDir) {
  var args = [
    '-x', '--audio-format', 'mp3', '--audio-quality', '5',
    '--no-playlist', '--no-warnings', '--no-progress',
    '-o', path.join(workDir, 'audio.%(ext)s'), url
  ]
  if (process.env.FFMPEG_PATH) args.push('--ffmpeg-location', process.env.FFMPEG_PATH)
  args = args.concat(ytdlpExtraArgs())
  var res = await run(bin, args, { timeout: 5 * 60 * 1000 })
  var file = path.join(workDir, 'audio.mp3')
  var ok = false
  try { ok = fs.existsSync(file) && fs.statSync(file).size > 10000 } catch (err) {}
  if (!ok) {
    var raw = errLine(res.err)
    if (/Sign in to confirm|not a bot/i.test(res.err)) {
      var ck = findCookieFile()
      raw = ck
        ? 'YouTube rejected the cookies in use (export fresh cookies from a private window)'
        : 'YouTube blocked this server and no cookies file was found'
    }
    throw new Error(raw)
  }
  return file
}

/* ------------------------------------------------------------------ */
/* LRC parsing                                                         */
/* ------------------------------------------------------------------ */

/**
 * Parse LRC text into [{ t: ms, text }] sorted by time.
 * Empty text rows are kept (they mark instrumental gaps).
 */
export function parseLrc(text) {
  var rows = []
  String(text || '').split(/\r?\n/).forEach(function (raw) {
    var line = raw.trim()
    var re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
    var stamps = []
    var m
    while ((m = re.exec(line)) !== null) {
      var frac = m[3] ? parseInt((m[3] + '00').slice(0, 3), 10) : 0
      stamps.push(parseInt(m[1], 10) * 60000 + parseInt(m[2], 10) * 1000 + frac)
    }
    if (!stamps.length) return
    var body = line
      .replace(/\[[^\]]*\]/g, '')
      .replace(/<\d+:\d+(?:[.:]\d+)?>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    stamps.forEach(function (t) { rows.push({ t: t, text: body }) })
  })
  rows.sort(function (a, b) { return a.t - b.t })
  return rows
}

function countLines(rows) {
  var n = 0
  for (var i = 0; i < rows.length; i++) if (rows[i].text) n++
  return n
}

function buildLines(rows, offsetMs) {
  var out = []
  for (var i = 0; i < rows.length; i++) {
    if (!rows[i].text) continue
    var start = Math.max(0, rows[i].t + offsetMs)
    var nextT = (i + 1 < rows.length) ? Math.max(0, rows[i + 1].t + offsetMs) : start + 6000
    var end = Math.min(nextT, start + 9000)
    if (end - start < 600) end = start + 600
    out.push({ start: start, end: end, text: assText(rows[i].text) })
  }
  return out
}

/* ------------------------------------------------------------------ */
/* lrclib                                                              */
/* ------------------------------------------------------------------ */

function parseQuery(q) {
  var s = String(q || '').replace(/\s+/g, ' ').trim()
  var parts = s.split(/\s+[-\u2013\u2014]\s+/)
  if (parts.length >= 2) {
    return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim(), plain: parts.join(' ') }
  }
  return { artist: '', title: s, plain: s }
}

async function findLyrics(parsed) {
  var attempts = []
  if (parsed.artist) attempts.push({ artist_name: parsed.artist, track_name: parsed.title })
  attempts.push({ q: parsed.plain })
  var seen = {}
  var out = []
  for (var a = 0; a < attempts.length; a++) {
    var data = []
    try {
      var res = await axios.get('https://lrclib.net/api/search', {
        params: attempts[a],
        timeout: 15000,
        headers: { 'User-Agent': UA }
      })
      data = Array.isArray(res.data) ? res.data : []
    } catch (err) {
      data = []
    }
    for (var i = 0; i < data.length; i++) {
      var it = data[i]
      if (!it || !it.id || seen[it.id]) continue
      seen[it.id] = true
      if (it.instrumental || !it.syncedLyrics) continue
      var rows = parseLrc(it.syncedLyrics)
      var count = countLines(rows)
      if (count < 4) continue
      out.push({
        id: it.id,
        trackName: String(it.trackName || parsed.title || 'Unknown'),
        artistName: String(it.artistName || parsed.artist || 'Unknown'),
        duration: Number(it.duration) || 0,
        rows: rows,
        count: count
      })
      if (out.length >= 6) break
    }
    if (out.length) break
  }
  return out
}

function buildPairs(lyrics, entries) {
  var pairs = []
  for (var i = 0; i < lyrics.length; i++) {
    var l = lyrics[i]
    if (!(l.duration > 0)) continue
    for (var j = 0; j < entries.length; j++) {
      var diff = Math.abs(l.duration - entries[j].duration)
      if (diff > MAX_DIFF) continue
      pairs.push({ lyric: l, entry: entries[j], diff: diff, score: diff + i * 1.5 + j * 0.2 })
    }
  }
  pairs.sort(function (a, b) { return a.score - b.score })
  var seenVid = {}
  var uniq = []
  for (var k = 0; k < pairs.length; k++) {
    var key = pairs[k].entry.id
    if (seenVid[key]) continue
    seenVid[key] = true
    uniq.push(pairs[k])
  }
  return uniq
}

/* ------------------------------------------------------------------ */
/* ASS generation                                                      */
/* ------------------------------------------------------------------ */

function pad2(n) { return (n < 10 ? '0' : '') + n }

function assTime(ms) {
  ms = Math.max(0, Math.round(ms))
  var cs = Math.floor(ms / 10) % 100
  var s = Math.floor(ms / 1000) % 60
  var m = Math.floor(ms / 60000) % 60
  var h = Math.floor(ms / 3600000)
  return h + ':' + pad2(m) + ':' + pad2(s) + '.' + pad2(cs)
}

function assText(s) {
  return String(s || '')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '/')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function fitSize(text, base) {
  var len = text.length
  if (len <= 36) return base
  return Math.max(Math.round(base * 36 / len), Math.round(base * 0.5))
}

function kfText(text, sweepMs) {
  var words = text.split(' ').filter(Boolean)
  if (!words.length) return text
  var weights = words.map(function (w) { return Math.max(1, w.length) })
  var total = 0
  weights.forEach(function (w) { total += w })
  var cs = Math.max(words.length, Math.round(sweepMs / 10))
  var used = 0
  var out = ''
  for (var i = 0; i < words.length; i++) {
    var last = i === words.length - 1
    var part = last ? Math.max(1, cs - used) : Math.max(1, Math.round(cs * weights[i] / total))
    used += part
    out += '{\\kf' + part + '}' + words[i] + (last ? '' : ' ')
  }
  return out
}

function buildAss(lines, meta, W, H, totalMs) {
  var cx = Math.round(W / 2)
  var yPrev = Math.round(H * 0.28)
  var yCur = Math.round(H * 0.45)
  var yNext = Math.round(H * 0.61)
  var fsCur = Math.round(H * 0.08)
  var fsDim = Math.round(H * 0.052)
  var fsTag = Math.round(H * 0.034)
  var fsTitle = Math.round(H * 0.095)
  var fsArtist = Math.round(H * 0.055)

  var out = []
  out.push('[Script Info]')
  out.push('ScriptType: v4.00+')
  out.push('PlayResX: ' + W)
  out.push('PlayResY: ' + H)
  out.push('WrapStyle: 0')
  out.push('ScaledBorderAndShadow: yes')
  out.push('')
  out.push('[V4+ Styles]')
  out.push('Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding')
  out.push('Style: Cur,' + FONT + ',' + fsCur + ',&H0035E6A3,&H00FFFFFF,&H00120D0B,&H80000000,-1,0,0,0,100,100,0,0,1,3,0,5,40,40,20,1')
  out.push('Style: Dim,' + FONT + ',' + fsDim + ',&H00A38F8B,&H00A38F8B,&H00120D0B,&H80000000,0,0,0,0,100,100,0,0,1,2,0,5,40,40,20,1')
  out.push('Style: Tag,' + FONT + ',' + fsTag + ',&H00FC84C0,&H00FC84C0,&H00120D0B,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,8,40,40,10,1')
  out.push('Style: Title,' + FONT + ',' + fsTitle + ',&H00FFFFFF,&H00FFFFFF,&H00120D0B,&H80000000,-1,0,0,0,100,100,0,0,1,3,0,5,40,40,20,1')
  out.push('Style: Artist,' + FONT + ',' + fsArtist + ',&H00FC84C0,&H00FC84C0,&H00120D0B,&H80000000,0,0,0,0,100,100,0,0,1,2,0,5,40,40,20,1')
  out.push('')
  out.push('[Events]')
  out.push('Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text')

  function ev(style, s, e, y, fs, extra, text) {
    if (!text || e <= s) return
    out.push('Dialogue: 0,' + assTime(s) + ',' + assTime(e) + ',' + style + ',,0,0,0,,{\\an5\\pos(' + cx + ',' + y + ')\\fs' + fs + (extra || '') + '}' + text)
  }

  var tagText = assText(meta.artist + ' - ' + meta.title)
  out.push('Dialogue: 1,' + assTime(0) + ',' + assTime(totalMs) + ',Tag,,0,0,0,,{\\an8\\pos(' + cx + ',' + Math.round(H * 0.03) + ')}' + tagText)

  if (lines.length && lines[0].start >= 3000) {
    var t0 = 300
    var t1 = lines[0].start - 300
    var title = assText(meta.title)
    var artist = assText(meta.artist)
    ev('Title', t0, t1, Math.round(H * 0.38), fitSize(title, fsTitle), '\\fad(300,300)', title)
    ev('Artist', t0, t1, Math.round(H * 0.52), fitSize(artist, fsArtist), '\\fad(300,300)', artist)
  }

  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i]
    var sweep = Math.min(ln.end - ln.start, Math.max(1800, ln.text.length * 170))
    ev('Cur', ln.start, ln.end, yCur, fitSize(ln.text, fsCur), '\\fad(100,80)', kfText(ln.text, sweep))
    if (i > 0) ev('Dim', ln.start, ln.end, yPrev, fitSize(lines[i - 1].text, fsDim), '', lines[i - 1].text)
    if (i + 1 < lines.length) {
      ev('Dim', ln.start, ln.end, yNext, fitSize(lines[i + 1].text, fsDim), '', lines[i + 1].text)
      var gapStart = ln.end
      var gapEnd = lines[i + 1].start
      if (gapEnd - gapStart >= 300) {
        ev('Dim', gapStart, gapEnd, yPrev, fitSize(ln.text, fsDim), '', ln.text)
        ev('Dim', gapStart, gapEnd, yCur, fitSize(lines[i + 1].text, fsDim), '', lines[i + 1].text)
      }
    }
  }
  return out.join('\n') + '\n'
}

/* ------------------------------------------------------------------ */
/* ffmpeg render                                                       */
/* ------------------------------------------------------------------ */

async function hasAssFilter() {
  if (assChecked !== null) return assChecked
  var res = await run(FFMPEG, ['-hide_banner', '-filters'], { timeout: 15000 })
  assChecked = /^\s*\S+\s+ass\s/m.test(res.out)
  return assChecked
}

async function renderVideo(workDir, W, H) {
  var waveH = Math.round(H * 0.18 / 2) * 2
  var waveY = H - waveH - Math.round(H * 0.03)
  var fontsPart = ''
  try {
    if (fs.existsSync(FONTS_DIR) && /^[\w\/.\- ]+$/.test(FONTS_DIR)) {
      fontsPart = ":fontsdir='" + FONTS_DIR + "'"
    }
  } catch (err) {}
  var fc =
    '[1:a]asplit=2[aout][awv];' +
    '[awv]showwaves=s=' + W + 'x' + waveH + ':mode=cline:colors=0xa3e635:rate=15[wv];' +
    '[0:v][wv]overlay=0:' + waveY + ':shortest=1[bg];' +
    '[bg]ass=karaoke.ass' + fontsPart + '[vout]'
  var args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x0b0d12:s=' + W + 'x' + H + ':r=15',
    '-i', 'audio.mp3',
    '-filter_complex', fc,
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27',
    '-pix_fmt', 'yuv420p', '-g', '30', '-r', '15',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    '-shortest', '-t', String(MAX_SEC + 10),
    'out.mp4'
  ]
  var res = await run(FFMPEG, args, { cwd: workDir, timeout: 20 * 60 * 1000 })
  var out = path.join(workDir, 'out.mp4')
  var ok = false
  try { ok = fs.existsSync(out) && fs.statSync(out).size > 10000 } catch (err) {}
  if (!ok) throw new Error('Video render failed: ' + errLine(res.err))
  return out
}

/* ------------------------------------------------------------------ */
/* cache                                                               */
/* ------------------------------------------------------------------ */

function listCache() {
  var items = []
  try {
    var names = fs.readdirSync(CACHE_DIR)
    for (var i = 0; i < names.length; i++) {
      if (!/\.mp4$/i.test(names[i])) continue
      var p = path.join(CACHE_DIR, names[i])
      try {
        var st = fs.statSync(p)
        items.push({ file: p, size: st.size, mtime: st.mtimeMs })
      } catch (err) {}
    }
  } catch (err) {}
  return items
}

function pruneCache() {
  var items = listCache().sort(function (a, b) { return b.mtime - a.mtime })
  for (var i = CACHE_MAX; i < items.length; i++) {
    try { fs.unlinkSync(items[i].file) } catch (err) {}
  }
}

function cleanStaleWork() {
  try {
    var names = fs.readdirSync(CACHE_DIR)
    var now = Date.now()
    for (var i = 0; i < names.length; i++) {
      if (names[i].indexOf('work_') !== 0) continue
      var p = path.join(CACHE_DIR, names[i])
      try {
        if (now - fs.statSync(p).mtimeMs > 2 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true })
      } catch (err) {}
    }
  } catch (err) {}
}

function rmWork(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch (err) {}
}

export function cacheInfo() {
  var items = listCache()
  var bytes = 0
  items.forEach(function (i) { bytes += i.size })
  return { dir: CACHE_DIR, count: items.length, files: items.length, bytes: bytes, size: bytes, max: CACHE_MAX }
}

export function clearCache() {
  var items = listCache()
  var bytes = 0
  var n = 0
  items.forEach(function (i) {
    try { fs.unlinkSync(i.file); n++; bytes += i.size } catch (err) {}
  })
  return { removed: n, count: n, files: n, bytes: bytes, freed: bytes }
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

/**
 * @param {string} query  "artist - title" or free text
 * @param {{offsetMs?:number, height?:number}} opts
 * @param {(stage:string, info?:object)=>void} onStage
 * @returns {Promise<{file,title,artist,duration,lines,diffSec,cached}>}
 */
export async function renderKaraoke(query, opts, onStage) {
  opts = opts || {}
  var height = SIZES[Number(opts.height)] ? Number(opts.height) : 480
  var W = SIZES[height]
  var offsetMs = Math.max(-30000, Math.min(30000, Number(opts.offsetMs) || 0))

  function stage(name, info) {
    if (typeof onStage !== 'function') return
    try { onStage(name, info || {}) } catch (err) {}
  }

  var q = String(query || '').trim()
  if (q.length < 2) throw new Error('Song name is too short')

  fs.mkdirSync(CACHE_DIR, { recursive: true })
  cleanStaleWork()

  if (!(await hasAssFilter())) {
    throw new Error('ffmpeg has no libass support (the ass filter is missing)')
  }

  var bin = await resolveYtDlp()
  var parsed = parseQuery(q)

  stage('lyrics')
  var lyrics = await findLyrics(parsed)
  if (!lyrics.length) {
    throw new Error('No synced lyrics found for this song. Try the format: artist - title')
  }

  var sources = [
    { prefix: 'ytsearch', n: 6, label: 'youtube', suffix: ' audio' },
    { prefix: 'scsearch', n: 5, label: 'soundcloud', suffix: '' }
  ]
  var lastErr = ''
  var anyPairs = false

  for (var si = 0; si < sources.length; si++) {
    var src = sources[si]
    stage('search', { source: src.label })
    var entries = []
    try {
      entries = await searchEntries(bin, src.prefix, src.n, parsed.plain + src.suffix)
    } catch (err) {
      lastErr = String(err && err.message ? err.message : err)
      continue
    }
    var pairs = buildPairs(lyrics, entries)
    if (!pairs.length) continue
    anyPairs = true

    var tries = Math.min(3, pairs.length)
    for (var pi = 0; pi < tries; pi++) {
      var pr = pairs[pi]
      var safeId = String(pr.entry.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
      var key = [CACHE_VER, 'l' + pr.lyric.id, src.label.charAt(0) + safeId, 'o' + offsetMs, 'h' + height].join('_')
      var outFile = path.join(CACHE_DIR, key + '.mp4')

      var result = {
        file: outFile,
        title: pr.lyric.trackName,
        artist: pr.lyric.artistName,
        duration: Math.round(pr.lyric.duration || pr.entry.duration),
        lines: pr.lyric.count,
        diffSec: Math.round(pr.diff * 10) / 10,
        cached: false,
        source: src.label
      }

      if (fs.existsSync(outFile)) {
        try { var now = new Date(); fs.utimesSync(outFile, now, now) } catch (err) {}
        result.cached = true
        return result
      }

      var work = path.join(CACHE_DIR, 'work_' + Date.now() + '_' + Math.floor(Math.random() * 100000))
      fs.mkdirSync(work, { recursive: true })
      try {
        stage('audio', { source: src.label })
        try {
          await downloadAudio(bin, pr.entry.url, work)
        } catch (err) {
          lastErr = String(err && err.message ? err.message : err)
          continue
        }

        stage('render')
        var lines = buildLines(pr.lyric.rows, offsetMs)
        var totalMs = Math.round((pr.lyric.duration || pr.entry.duration) * 1000) + 2000
        var ass = buildAss(lines, { title: pr.lyric.trackName, artist: pr.lyric.artistName }, W, height, totalMs)
        fs.writeFileSync(path.join(work, 'karaoke.ass'), ass, 'utf8')

        var rendered = await renderVideo(work, W, height)
        fs.renameSync(rendered, outFile)
        pruneCache()
        return result
      } finally {
        rmWork(work)
      }
    }
  }

  if (anyPairs && lastErr) throw new Error('Audio download failed: ' + lastErr)
  if (lastErr && !anyPairs) throw new Error('Audio search failed: ' + lastErr)
  throw new Error('No audio found that matches the lyrics length (max difference ' + MAX_DIFF + 's)')
}