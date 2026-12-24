/**
 * plugins/plmove.js
 * Move a playlist between Spotify and YouTube (read + match + export, no OAuth).
 * Commands: plmove | sp2yt | yt2sp | moveplaylist
 * Env: PLMOVE_MAX (100, max 200) PLMOVE_CONCURRENCY (3)
 *      SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET (optional, public playlists via API)
 *      YTDLP_COOKIES / YTDLP_YT_CLIENTS / YTDLP_PROXY, FFMPEG_PATH
 */
import axios from 'axios'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { ensureYtDlp } from '../lib/installer.js'

var ROOT = process.cwd()
var MAX_TRACKS = Math.min(200, Math.max(5, parseInt(process.env.PLMOVE_MAX || '100', 10) || 100))
var CONCURRENCY = Math.min(5, Math.max(1, parseInt(process.env.PLMOVE_CONCURRENCY || '3', 10) || 3))
var UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
var busy = false

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

async function react(m, emoji) {
  try { if (typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

function bar(done, total) {
  var n = total > 0 ? Math.round((done / total) * 10) : 0
  var s = ''
  for (var i = 0; i < 10; i++) s += i < n ? '▰' : '▱'
  return s
}

function run(cmd, args, timeout) {
  return new Promise(function (resolve) {
    var out = ''
    var err = ''
    var done = false
    var timer = null
    var child = null
    function fin(code) {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve({ code: code, out: out, err: err })
    }
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      err = String(e && e.message ? e.message : e)
      return fin(-1)
    }
    child.stdout.on('data', function (d) { out += d; if (out.length > 6000000) out = out.slice(-3000000) })
    child.stderr.on('data', function (d) { err += d; if (err.length > 100000) err = err.slice(-50000) })
    child.on('error', function (e) { err += String(e && e.message ? e.message : e); fin(-1) })
    child.on('close', function (code) { fin(code) })
    timer = setTimeout(function () {
      err += '\nTimed out'
      try { child.kill('SIGKILL') } catch (e) {}
      fin(-2)
    }, timeout || 60000)
  })
}

function findCookieFile() {
  var list = [
    process.env.YTDLP_COOKIES,
    path.join(ROOT, 'database', 'youtube-cookies.txt'),
    path.join(ROOT, 'cookies.txt')
  ]
  for (var i = 0; i < list.length; i++) {
    if (!list[i]) continue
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

function lastError(text) {
  var lines = String(text || '').split('\n').map(function (l) { return l.trim() }).filter(Boolean)
  var errs = lines.filter(function (l) { return /ERROR/.test(l) })
  return (errs.length ? errs[errs.length - 1] : (lines[lines.length - 1] || 'unknown error')).slice(0, 220)
}

function parseJsonLines(text) {
  var out = []
  String(text || '').split('\n').forEach(function (line) {
    line = line.trim()
    if (!line) return
    try { out.push(JSON.parse(line)) } catch (err) {}
  })
  return out
}

function csvCell(v) {
  var s = String(v == null ? '' : v).replace(/\r?\n/g, ' ')
  return '"' + s.replace(/"/g, '""') + '"'
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
}

function tokens(s) {
  return norm(s).split(' ').filter(function (w) { return w.length > 1 })
}

/* ------------------------------------------------------------------ */
/* input detection                                                     */
/* ------------------------------------------------------------------ */

function detect(raw) {
  var s = String(raw || '').trim()
  var sp = /(?:open\.spotify\.com\/(?:intl-[a-z]+\/)?|spotify:)(playlist|album)[\/:]([A-Za-z0-9]{22})/i.exec(s)
  if (sp) return { kind: 'spotify', type: sp[1].toLowerCase(), id: sp[2] }
  if (/youtu\.?be/i.test(s)) {
    var yt = /[?&]list=([\w-]{10,64})/.exec(s)
    if (yt) return { kind: 'youtube', id: yt[1] }
  }
  return null
}

/* ------------------------------------------------------------------ */
/* Spotify reader                                                      */
/* ------------------------------------------------------------------ */

function findTrackList(node, depth) {
  if (!node || typeof node !== 'object' || depth > 14) return null
  if (Array.isArray(node.trackList) && node.trackList.length) return node
  var keys = Object.keys(node)
  for (var i = 0; i < keys.length; i++) {
    var r = findTrackList(node[keys[i]], depth + 1)
    if (r) return r
  }
  return null
}

async function spotifyEmbed(type, id) {
  var res = await axios.get('https://open.spotify.com/embed/' + type + '/' + id, {
    timeout: 25000,
    headers: { 'User-Agent': UA_WEB, 'Accept-Language': 'en-US,en;q=0.9' },
    validateStatus: function () { return true }
  })
  if (res.status === 404) throw new Error('Spotify playlist not found (is it public?)')
  if (res.status !== 200) throw new Error('Spotify answered ' + res.status)
  var html = String(res.data || '')
  var mm = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html)
  if (!mm) throw new Error('Spotify page format changed (no data block)')
  var data = JSON.parse(mm[1])
  var entity = findTrackList(data, 0)
  if (!entity) throw new Error('Spotify page format changed (no track list)')
  var tracks = entity.trackList.map(function (t) {
    return {
      title: String(t.title || '').trim(),
      artist: String(t.subtitle || '').replace(/\u00a0/g, ' ').trim(),
      durationSec: t.duration > 0 ? Math.round(Number(t.duration) / 1000) : 0
    }
  }).filter(function (t) { return t.title })
  return { name: String(entity.name || entity.title || 'Spotify ' + type), tracks: tracks }
}

async function spotifyApi(id) {
  var cid = process.env.SPOTIFY_CLIENT_ID
  var sec = process.env.SPOTIFY_CLIENT_SECRET
  if (!cid || !sec) return null
  var tk = await axios.post('https://accounts.spotify.com/api/token', 'grant_type=client_credentials', {
    timeout: 20000,
    headers: {
      Authorization: 'Basic ' + Buffer.from(cid + ':' + sec).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    validateStatus: function () { return true }
  })
  if (tk.status !== 200 || !tk.data || !tk.data.access_token) return null
  var auth = { Authorization: 'Bearer ' + tk.data.access_token }
  var tracks = []
  var name = 'Spotify playlist'
  var meta = await axios.get('https://api.spotify.com/v1/playlists/' + id + '?fields=name', {
    timeout: 20000, headers: auth, validateStatus: function () { return true }
  })
  if (meta.status !== 200) return null
  name = String(meta.data.name || name)
  var offset = 0
  while (tracks.length < MAX_TRACKS && offset < 1000) {
    var page = await axios.get('https://api.spotify.com/v1/playlists/' + id + '/tracks?limit=100&offset=' + offset + '&fields=items(track(name,duration_ms,artists(name))),next', {
      timeout: 20000, headers: auth, validateStatus: function () { return true }
    })
    if (page.status !== 200 || !page.data || !Array.isArray(page.data.items)) {
      if (!tracks.length) return null
      break
    }
    page.data.items.forEach(function (it) {
      var t = it && it.track
      if (!t || !t.name) return
      tracks.push({
        title: String(t.name),
        artist: (t.artists || []).map(function (a) { return a.name }).join(', '),
        durationSec: t.duration_ms > 0 ? Math.round(t.duration_ms / 1000) : 0
      })
    })
    if (!page.data.next) break
    offset += 100
  }
  return { name: name, tracks: tracks }
}

async function readSpotify(src) {
  if (src.type === 'playlist') {
    try {
      var viaApi = await spotifyApi(src.id)
      if (viaApi && viaApi.tracks.length) return { name: viaApi.name, tracks: viaApi.tracks, via: 'API' }
    } catch (err) {}
  }
  var emb = await spotifyEmbed(src.type, src.id)
  return { name: emb.name, tracks: emb.tracks, via: 'embed page', capped: emb.tracks.length >= 100 }
}

/* ------------------------------------------------------------------ */
/* YouTube reader + title cleaning                                     */
/* ------------------------------------------------------------------ */

function cleanTitle(raw, channel) {
  var s = String(raw || '')
  s = s.replace(/[\(\[\{][^\)\]\}]*(official|lyric|lyrics|video|audio|visuali[sz]er|remaster|remastered|\bhd\b|\bhq\b|4k|\bmv\b|clip|full song)[^\)\]\}]*[\)\]\}]/gi, ' ')
  s = s.replace(/\b(official\s+(music\s+)?(video|audio)|lyrics?\s+video|lyrics?|visuali[sz]er|audio only|full audio)\b/gi, ' ')
  s = s.replace(/[\(\[\{]\s*(ft|feat)\.?[^\)\]\}]*[\)\]\}]/gi, ' ')
  s = s.replace(/\s+(ft|feat)\.?\s+.*$/i, ' ')
  s = s.replace(/[|\u2022].*$/, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  var artist = ''
  var title = s
  var parts = s.split(/\s+[-\u2013\u2014]\s+/)
  if (parts.length >= 2) {
    artist = parts[0].trim()
    title = parts.slice(1).join(' - ').trim()
  } else {
    artist = String(channel || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim()
  }
  title = title.replace(/^["'\u201c]+|["'\u201d]+$/g, '').trim()
  return { artist: artist, title: title }
}

async function readYoutube(bin, src) {
  var url = 'https://www.youtube.com/playlist?list=' + src.id
  var args = [url, '--flat-playlist', '--dump-json', '--no-warnings', '--playlist-end', String(MAX_TRACKS)].concat(extraArgs())
  var res = await run(bin, args, 120000)
  var rows = parseJsonLines(res.out)
  if (!rows.length) {
    if (/private|unavailable|does not exist/i.test(res.err)) throw new Error('Playlist is private or unavailable (it must be public or unlisted)')
    throw new Error('Could not read the playlist: ' + lastError(res.err))
  }
  var tracks = []
  rows.forEach(function (e) {
    var t = String(e.title || '')
    if (!t || /^\[(private|deleted) video\]$/i.test(t)) return
    var c = cleanTitle(t, e.channel || e.uploader || '')
    if (!c.title) return
    tracks.push({
      title: c.title,
      artist: c.artist,
      original: t,
      durationSec: Number(e.duration) > 0 ? Math.round(Number(e.duration)) : 0,
      id: String(e.id || '')
    })
  })
  var name = 'YouTube playlist'
  if (rows[0] && rows[0].playlist_title) name = String(rows[0].playlist_title)
  return { name: name, tracks: tracks }
}

/* ------------------------------------------------------------------ */
/* matching Spotify track -> YouTube video                             */
/* ------------------------------------------------------------------ */

var BAD_WORDS = ['live', 'cover', 'remix', 'karaoke', 'reaction', 'instrumental', 'slowed', 'nightcore', 'sped', 'tutorial', 'lesson', '8d']

function scoreCandidate(track, c) {
  var wantTitle = norm(track.title)
  var vidTitle = norm(c.title)
  var score = 0
  var tt = tokens(track.title)
  var hit = 0
  for (var i = 0; i < tt.length; i++) if (vidTitle.indexOf(tt[i]) >= 0) hit++
  var cover = tt.length ? hit / tt.length : 0
  if (cover < 0.5) return -100
  score += cover * 10
  var firstArtist = tokens(track.artist.split(',')[0])
  var ahit = 0
  var hay = vidTitle + ' ' + norm(c.channel)
  for (var a = 0; a < firstArtist.length; a++) if (hay.indexOf(firstArtist[a]) >= 0) ahit++
  if (firstArtist.length) score += (ahit / firstArtist.length) * 6
  if (/-\s*topic$/i.test(c.channel || '')) score += 3
  if (/vevo$/i.test(c.channel || '') || /official/i.test(c.title)) score += 1
  for (var b = 0; b < BAD_WORDS.length; b++) {
    var w = BAD_WORDS[b]
    if (new RegExp('\\b' + w + '\\b').test(vidTitle) && wantTitle.indexOf(w) < 0) score -= 6
  }
  if (track.durationSec > 0 && c.duration > 0) {
    var diff = Math.abs(track.durationSec - c.duration)
    if (diff <= 3) score += 6
    else if (diff <= 8) score += 3
    else if (diff <= 15) score += 0
    else return -100
  }
  return score
}

async function findOnYoutube(bin, track) {
  var q = (track.artist ? track.artist.split(',')[0] + ' ' : '') + track.title
  var args = ['ytsearch5:' + q, '--flat-playlist', '--dump-json', '--no-warnings'].concat(extraArgs())
  var res = await run(bin, args, 45000)
  var rows = parseJsonLines(res.out)
  var best = null
  var bestScore = 3
  rows.forEach(function (e) {
    if (!e.id) return
    var cand = { id: String(e.id), title: String(e.title || ''), channel: String(e.channel || e.uploader || ''), duration: Number(e.duration) || 0 }
    var sc = scoreCandidate(track, cand)
    if (sc > bestScore) { bestScore = sc; best = cand }
  })
  if (best) return { id: best.id, title: best.title, channel: best.channel, score: bestScore }
  return { error: rows.length ? 'no close match' : (res.code === 0 ? 'no results' : lastError(res.err)) }
}

async function matchAll(bin, tracks, onProgress) {
  var results = new Array(tracks.length)
  var next = 0
  var done = 0
  async function worker() {
    while (true) {
      var i = next++
      if (i >= tracks.length) return
      var r
      try { r = await findOnYoutube(bin, tracks[i]) } catch (err) { r = { error: 'search failed' } }
      results[i] = r
      done++
      onProgress(done, tracks.length)
    }
  }
  var workers = []
  for (var w = 0; w < CONCURRENCY; w++) workers.push(worker())
  await Promise.all(workers)
  return results
}

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */

function helpText(prefix) {
  return [
    '⌘ *𝗣𝗟𝗔𝗬𝗟𝗜𝗦𝗧 𝗠𝗢𝗩𝗘* ⌘',
    '',
    '✦ *𝗨𝗦𝗔𝗚𝗘*',
    '> ✦ *Spotify to YouTube:* ' + prefix + 'plmove <spotify playlist link>',
    '> ✦ *YouTube to Spotify:* ' + prefix + 'plmove <youtube playlist link>',
    '',
    '✦ *𝗪𝗛𝗔𝗧 𝗬𝗢𝗨 𝗚𝗘𝗧*',
    '> ◈ *To YouTube:* play links for every matched track + a CSV',
    '> ◈ *To Spotify:* cleaned track list, Spotify search links + a CSV',
    '> ◈ The CSV can be imported by Soundiiz or TuneMyMusic',
    '',
    '✦ *𝗡𝗢𝗧𝗘𝗦*',
    '> ◈ Playlists must be public or unlisted',
    '> ◈ Up to ' + MAX_TRACKS + ' tracks per playlist',
    '> ◈ Matching is by title, artist and duration, so a few misses are normal',
    '',
    '▷ _No login needed, nothing is created in your accounts_'
  ].join('\n')
}

function makeStatus(conn, m) {
  var key = null
  var last = 0
  return async function (text, force) {
    var now = Date.now()
    if (!force && now - last < 3500) return
    last = now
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

function labelOf(t) {
  return (t.artist ? t.artist + ' - ' : '') + t.title
}

/* ------------------------------------------------------------------ */
/* flows                                                               */
/* ------------------------------------------------------------------ */

async function spotifyToYoutube(conn, m, src, status) {
  await status('〘 ⏳ 〙 *Reading Spotify*\n> ◈ *Step:* Loading the playlist', true)
  var pl = await readSpotify(src)
  var tracks = pl.tracks.slice(0, MAX_TRACKS)
  if (!tracks.length) throw new Error('The playlist has no readable tracks')

  var bin = await resolveYtDlp()
  var results = await matchAll(bin, tracks, function (done, total) {
    status('〘 ⏳ 〙 *Matching on YouTube*\n> ✦ *Playlist:* ' + pl.name.slice(0, 40) + '\n> ◈ *Progress:* ' + bar(done, total) + ' ' + done + '/' + total)
  })

  var ids = []
  var missing = []
  var csv = ['artist,title,status,youtube_url,youtube_title']
  for (var i = 0; i < tracks.length; i++) {
    var r = results[i] || { error: 'no result' }
    if (r.id) {
      ids.push(r.id)
      csv.push([csvCell(tracks[i].artist), csvCell(tracks[i].title), 'matched', csvCell('https://www.youtube.com/watch?v=' + r.id), csvCell(r.title)].join(','))
    } else {
      missing.push({ t: tracks[i], why: r.error })
      csv.push([csvCell(tracks[i].artist), csvCell(tracks[i].title), 'missing', '""', csvCell(r.error)].join(','))
    }
  }

  var out = ['〘 ✓ 〙 *Playlist converted*', '> ✦ *From:* Spotify (' + pl.via + ')', '> ✦ *Name:* ' + pl.name.slice(0, 50), '> ✦ *Matched:* ' + ids.length + '/' + tracks.length]
  if (pl.capped) out.push('> ⚠ *Embed pages show only the first 100 tracks*')
  if (ids.length) {
    out.push('', '✦ *𝗣𝗟𝗔𝗬 𝗟𝗜𝗡𝗞𝗦*')
    for (var p = 0; p * 50 < ids.length; p++) {
      var chunk = ids.slice(p * 50, p * 50 + 50)
      out.push('> ◈ *Part ' + (p + 1) + ' (' + chunk.length + '):* https://www.youtube.com/watch_videos?video_ids=' + chunk.join(','))
    }
  }
  if (missing.length) {
    out.push('', '✦ *𝗡𝗢𝗧 𝗙𝗢𝗨𝗡𝗗 (' + missing.length + ')*')
    missing.slice(0, 8).forEach(function (x) { out.push('> ⚠ ' + labelOf(x.t).slice(0, 70)) })
    if (missing.length > 8) out.push('> ⚠ ...and ' + (missing.length - 8) + ' more in the CSV')
  }
  out.push('', '▷ _Open a link, then use Save to playlist on YouTube_')
  await status('〘 ✓ 〙 *Done*\n> ◈ Sending the result', true)
  await m.reply(out.join('\n'))
  await sendCsv(conn, m, csv, pl.name, 'spotify-to-youtube')
}

async function youtubeToSpotify(conn, m, src, status) {
  await status('〘 ⏳ 〙 *Reading YouTube*\n> ◈ *Step:* Loading the playlist', true)
  var bin = await resolveYtDlp()
  var pl = await readYoutube(bin, src)
  var tracks = pl.tracks
  if (!tracks.length) throw new Error('The playlist has no readable tracks')

  var csv = ['artist,title,spotify_search_url,original_youtube_title']
  var lines = []
  var noArtist = 0
  for (var i = 0; i < tracks.length; i++) {
    var t = tracks[i]
    var q = (t.artist ? t.artist + ' ' : '') + t.title
    var url = 'https://open.spotify.com/search/' + encodeURIComponent(q)
    if (!t.artist) noArtist++
    csv.push([csvCell(t.artist), csvCell(t.title), csvCell(url), csvCell(t.original)].join(','))
    if (lines.length < 15) lines.push('> ◈ ' + (i + 1) + '. ' + labelOf(t).slice(0, 70))
  }

  var out = ['〘 ✓ 〙 *Playlist converted*', '> ✦ *From:* YouTube', '> ✦ *Name:* ' + pl.name.slice(0, 50), '> ✦ *Tracks:* ' + tracks.length]
  if (noArtist) out.push('> ⚠ *' + noArtist + ' track(s)* had no artist in the title, search may be less accurate')
  out.push('', '✦ *𝗖𝗟𝗘𝗔𝗡𝗘𝗗 𝗟𝗜𝗦𝗧*')
  out = out.concat(lines)
  if (tracks.length > 15) out.push('> ◈ ...and ' + (tracks.length - 15) + ' more in the CSV')
  out.push('', '▷ _Import the CSV in Soundiiz or TuneMyMusic to create the Spotify playlist_')
  await status('〘 ✓ 〙 *Done*\n> ◈ Sending the result', true)
  await m.reply(out.join('\n'))
  await sendCsv(conn, m, csv, pl.name, 'youtube-to-spotify')
}

async function sendCsv(conn, m, rows, name, kind) {
  var safe = String(name || 'playlist').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'playlist'
  try {
    await conn.sendMessage(m.chat, {
      document: Buffer.from('\ufeff' + rows.join('\n') + '\n', 'utf8'),
      mimetype: 'text/csv',
      fileName: safe + '-' + kind + '.csv',
      caption: '〘 ◈ 〙 *CSV export*\n> ◈ Importable by Soundiiz and TuneMyMusic'
    }, { quoted: m.raw || m })
  } catch (err) {}
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

async function handler(m, ctx) {
  ctx = ctx || {}
  var conn = ctx.conn
  var prefix = ctx.usedPrefix || '.'

  function bail(text) {
    m.skipLimit = true
    return m.reply(text)
  }

  var raw = (typeof ctx.text === 'string' && ctx.text.trim()) ? ctx.text.trim() : ((ctx.args || []).join(' ').trim())
  if (!raw && m.quoted) raw = String(m.quoted.text || m.quoted.caption || '').trim()
  if (!raw || /^help$/i.test(raw)) return bail(helpText(prefix))

  var src = detect(raw)
  if (!src) {
    return bail('〘 ⚠ 〙 *Link not recognized*\n> ◈ Send a Spotify playlist/album link or a YouTube playlist link (with list=).\n\n▷ _' + prefix + 'plmove help_')
  }
  if (busy) return bail('〘 ⏳ 〙 *Still working*\n> ◈ Wait for the previous conversion to finish.')
  busy = true

  var status = makeStatus(conn, m)
  try {
    await react(m, '⏳')
    if (src.kind === 'spotify') await spotifyToYoutube(conn, m, src, status)
    else await youtubeToSpotify(conn, m, src, status)
    await react(m, '✅')
  } catch (err) {
    m.skipLimit = true
    await react(m, '❌')
    var msg = String(err && err.message ? err.message : err).replace(/\s+/g, ' ').slice(0, 250)
    await m.reply('〘 ✕ 〙 *Conversion failed*\n> ◈ ' + msg)
  } finally {
    busy = false
  }
}

handler.help = ['plmove <playlist link>']
handler.tags = ['tools', 'downloader']
handler.command = ['plmove', 'sp2yt', 'yt2sp', 'moveplaylist']
handler.limit = true
handler.cooldown = 8000

export default handler