import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// Channel catalogue, kept fresh from the iptv-org API (https://github.com/iptv-org/api).
//
// Source order:
//   1. iptv-org API (streams.json + channels.json)   -> saved to database/tv-channels.json
//   2. iptv-org playlist (index.m3u)
//   3. the last saved local file (even if old)
//
// Env: TV_API_BASE, TV_REFRESH_HOURS (default 6), TV_AUTO_REFRESH=0 to disable the timer.

const DB_DIR = path.join(process.cwd(), 'database')
const LOCAL_FILE = path.join(DB_DIR, 'tv-channels.json')
const LOCAL_FILES = [LOCAL_FILE, path.join(process.cwd(), 'tv-channels.json')]

const REFRESH_HOURS = Math.max(1, Number(process.env.TV_REFRESH_HOURS) || 6)

const tv = {
  apiBase: String(process.env.TV_API_BASE || 'https://iptv-org.github.io/api').replace(/\/+$/, ''),
  playlistUrl: 'https://iptv-org.github.io/iptv/index.m3u',
  playlistTtlMs: REFRESH_HOURS * 60 * 60 * 1000,
  staleRetryMs: 10 * 60 * 1000,
  prevKeepMs: 2 * 60 * 60 * 1000,
  apiTimeoutMs: 90 * 1000,
  playlistTimeoutMs: 30 * 1000,
  probeTimeoutMs: 12 * 1000,
  maxNameLength: 70,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0'
}

function squash(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

function normalizeCountry(code) {
  const clean = String(code || '').trim().toLowerCase()
  if (!/^[a-z]{2}$/.test(clean)) return 'xx'
  return clean === 'uk' ? 'gb' : clean
}

// ---------------------------------------------------------------------------
// Parsing: m3u playlist
// ---------------------------------------------------------------------------

// Many streams only play with the right Referer / User-Agent. iptv-org writes them as
//   #EXTVLCOPT:http-referrer=...   and   #EXTVLCOPT:http-user-agent=...
function parsePlaylist(text) {
  const channels = []
  let info = null
  let referrer = ''
  let userAgent = ''
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#EXTINF')) {
      info = line
      referrer = ''
      userAgent = ''
    } else if (info !== null && /^#EXTVLCOPT:http-referrer=/i.test(line)) {
      referrer = line.slice(line.indexOf('=') + 1).trim()
    } else if (info !== null && /^#EXTVLCOPT:http-user-agent=/i.test(line)) {
      userAgent = line.slice(line.indexOf('=') + 1).trim()
    } else if (info !== null && /^https?:\/\//i.test(line)) {
      const name = info.slice(info.lastIndexOf(',') + 1).trim() || 'Unknown'
      const tvgId = /tvg-id="([^"]*)"/i.exec(info)
      const rawCountry = /\.([a-z]{2})@/i.exec(tvgId ? tvgId[1] : '')
      channels.push({
        name: name.slice(0, tv.maxNameLength),
        key: squash(name),
        country: normalizeCountry(rawCountry ? rawCountry[1] : 'xx'),
        url: line,
        referrer,
        userAgent
      })
      info = null
    }
  }
  return channels
}

// ---------------------------------------------------------------------------
// Parsing: iptv-org API
// ---------------------------------------------------------------------------

// Builds the display name the same way the m3u does: "Name (720p) [Geo-blocked]".
// The "[Not 24/7]" / "[Geo-blocked]" tags are what isFlagged() looks for.
function composeName(title, quality, label) {
  const base = String(title || '').trim() || 'Unknown'
  let full = base
  const q = String(quality || '').trim()
  const l = String(label || '').trim()
  if (q && !/\b\d{3,4}p\b/i.test(base)) full += ' (' + q + ')'
  if (l && base.toLowerCase().indexOf('[' + l.toLowerCase() + ']') === -1) full += ' [' + l + ']'
  if (full.length <= tv.maxNameLength) return full
  // Too long: shorten the name part, keep the quality / tags at the end.
  const tail = /(\s*\(\d{3,4}p\)(?:\s*\[[^\]]+\])*|(?:\s*\[[^\]]+\])+)\s*$/.exec(full)
  const suffix = tail ? tail[1] : ''
  const head = full.slice(0, full.length - (tail ? tail[0].length : 0))
  return head.slice(0, Math.max(8, tv.maxNameLength - suffix.length)).trim() + suffix
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'User-Agent': tv.userAgent, Accept: 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url)
  return res.json()
}

async function loadFromApi() {
  const streams = await fetchJson(tv.apiBase + '/streams.json', tv.apiTimeoutMs)
  if (!Array.isArray(streams) || !streams.length) throw new Error('streams.json is empty')

  const list = await fetchJson(tv.apiBase + '/channels.json', tv.apiTimeoutMs)
  if (!Array.isArray(list) || !list.length) throw new Error('channels.json is empty')

  // Keep only what is needed from channels.json (it is big).
  const meta = new Map()
  for (const c of list) {
    if (!c || !c.id) continue
    meta.set(c.id, {
      name: c.name,
      country: c.country,
      bad: Boolean(c.is_nsfw || c.closed)
    })
  }

  const seen = new Set()
  const out = []
  for (const s of streams) {
    if (!s || !s.channel) continue
    const url = String(s.url || '').trim()
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue
    const info = meta.get(s.channel)
    if (!info || info.bad) continue
    seen.add(url)
    const idCountry = /\.([a-z]{2})(?:@|$)/i.exec(String(s.channel))
    const name = composeName(s.title || info.name, s.quality, s.label)
    out.push({
      name,
      key: squash(name),
      country: normalizeCountry(info.country || (idCountry ? idCountry[1] : 'xx')),
      url,
      referrer: String(s.referrer || '').trim(),
      userAgent: String(s.user_agent || '').trim()
    })
  }
  if (!out.length) throw new Error('No usable streams in the API data')
  return out
}

async function loadFromPlaylist() {
  const res = await fetch(tv.playlistUrl, {
    headers: { 'User-Agent': tv.userAgent, Accept: '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(tv.playlistTimeoutMs)
  })
  if (!res.ok) throw new Error('Playlist HTTP ' + res.status)
  const channels = parsePlaylist(await res.text())
  if (!channels.length) throw new Error('The channel list is empty.')
  return channels
}

// ---------------------------------------------------------------------------
// Local file (saved copy of the last good download)
// ---------------------------------------------------------------------------

// Returns { channels, updatedAt, auto } or null.
// auto = true when the file was written by this module (has a "source" field).
function readLocal() {
  for (const file of LOCAL_FILES) {
    try {
      if (!fs.existsSync(file)) continue
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      const list = Array.isArray(data) ? data : data && data.channels
      if (!Array.isArray(list) || !list.length) continue
      const parsed = list
        .filter(item => item && /^https?:\/\//i.test(String(item.u || item.url || '').trim()))
        .map(item => {
          const name = String(item.n || item.name || 'Unknown').trim() || 'Unknown'
          return {
            name: name.slice(0, tv.maxNameLength),
            key: squash(name),
            country: normalizeCountry(item.c || item.country || 'xx'),
            url: String(item.u || item.url || '').trim(),
            referrer: String(item.r || item.referrer || '').trim(),
            userAgent: String(item.a || item.userAgent || '').trim()
          }
        })
      if (!parsed.length) continue
      const isObj = data && !Array.isArray(data)
      return {
        channels: parsed,
        updatedAt: isObj ? Date.parse(data.updated) || 0 : 0,
        auto: Boolean(isObj && data.source)
      }
    } catch (err) {}
  }
  return null
}

function saveLocal(channels, source) {
  try {
    fs.mkdirSync(DB_DIR, { recursive: true })
    // Keep the very first (old, hand-made) file once as a backup.
    const bak = LOCAL_FILE + '.bak'
    if (fs.existsSync(LOCAL_FILE) && !fs.existsSync(bak)) fs.copyFileSync(LOCAL_FILE, bak)
    const data = {
      updated: new Date().toISOString(),
      source,
      channels: channels.map(c => ({ n: c.name, u: c.url, c: c.country, r: c.referrer, a: c.userAgent }))
    }
    const tmp = LOCAL_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(data))
    fs.renameSync(tmp, LOCAL_FILE)
  } catch (err) {}
}

// ---------------------------------------------------------------------------
// In-memory catalogue + refresh
// ---------------------------------------------------------------------------

function signature(channels) {
  const h = crypto.createHash('md5')
  for (const c of channels) h.update(c.url + '\n')
  return h.digest('hex') + ':' + channels.length
}

// "at" is the list version (used by .tvpick buttons) and only changes when the content changes.
function applyChannels(channels, source, stale, checkedAt) {
  const now = Date.now()
  const sig = signature(channels)
  const prev = global.waTvPlaylist
  if (prev && prev.sig === sig) {
    prev.checkedAt = checkedAt || now
    prev.source = source
    prev.stale = Boolean(stale)
    return prev
  }
  if (prev) global.waTvPrev = Object.assign({}, prev, { retiredAt: now })
  global.waTvPlaylist = {
    at: now,
    checkedAt: checkedAt || now,
    channels,
    source,
    sig,
    stale: Boolean(stale)
  }
  return global.waTvPlaylist
}

async function doRefresh() {
  let channels = null
  let source = ''
  let lastError = null
  try {
    channels = await loadFromApi()
    source = 'iptv-org/api'
  } catch (err) {
    lastError = err
  }
  if (!channels) {
    try {
      channels = await loadFromPlaylist()
      source = 'iptv-org/playlist'
    } catch (err) {
      lastError = err
    }
  }
  if (channels && channels.length) {
    global.waTvLastError = ''
    saveLocal(channels, source)
    return applyChannels(channels, source, false)
  }
  global.waTvLastError = String((lastError && lastError.message) || lastError || 'unknown error')
  const local = readLocal()
  if (local) return applyChannels(local.channels, 'local-old', true)
  throw new Error('Failed to load the channel list. Try again later.')
}

// Downloads a fresh catalogue now. Concurrent calls share one download.
function refreshChannels() {
  if (global.waTvRefreshing) return global.waTvRefreshing
  const job = doRefresh()
  global.waTvRefreshing = job
  const clear = () => {
    global.waTvRefreshing = null
  }
  job.then(clear, clear)
  return job
}

async function loadChannels(forceRefresh = false) {
  const cached = global.waTvPlaylist
  const now = Date.now()
  if (!forceRefresh && cached) {
    const ttl = cached.stale ? tv.staleRetryMs : tv.playlistTtlMs
    if (now - cached.checkedAt < ttl) return cached.channels
  }
  if (!forceRefresh && !cached) {
    // A file written by this module and still fresh can be used without any download.
    const local = readLocal()
    if (local && local.auto && local.updatedAt && now - local.updatedAt < tv.playlistTtlMs) {
      return applyChannels(local.channels, 'local-cache', false, local.updatedAt).channels
    }
  }
  const result = await refreshChannels()
  return result.channels
}

// Info for a status command: { source, count, updatedAt, checkedAt, stale, error }
function tvStatus() {
  const c = global.waTvPlaylist
  return {
    source: c ? c.source : 'not loaded',
    count: c ? c.channels.length : 0,
    updatedAt: c ? c.at : 0,
    checkedAt: c ? c.checkedAt : 0,
    stale: c ? c.stale : false,
    error: global.waTvLastError || ''
  }
}

function startAutoRefresh() {
  if (global.waTvBoot) clearTimeout(global.waTvBoot)
  if (global.waTvTimer) clearInterval(global.waTvTimer)
  if (String(process.env.TV_AUTO_REFRESH || '') === '0') return
  global.waTvBoot = setTimeout(() => {
    loadChannels(false).catch(() => {})
  }, 20 * 1000)
  global.waTvTimer = setInterval(() => {
    refreshChannels().catch(() => {})
  }, tv.playlistTtlMs)
  if (global.waTvBoot.unref) global.waTvBoot.unref()
  if (global.waTvTimer.unref) global.waTvTimer.unref()
}
startAutoRefresh()

// ---------------------------------------------------------------------------
// Lookup helpers (unchanged behaviour)
// ---------------------------------------------------------------------------

function channelVersion() {
  return (global.waTvPlaylist && global.waTvPlaylist.at) || 0
}

function pickChannel(version, index) {
  let cached = global.waTvPlaylist
  if (!cached || String(cached.at) !== String(version)) {
    // A list shown before the last update stays usable for a while.
    const prev = global.waTvPrev
    if (prev && String(prev.at) === String(version) && Date.now() - prev.retiredAt < tv.prevKeepMs) {
      cached = prev
    } else {
      throw new Error('This list has expired. Send the TV list again.')
    }
  }
  const idx = Number(index)
  if (!Number.isInteger(idx) || idx < 0 || idx >= cached.channels.length) {
    throw new Error('Channel not found in the list.')
  }
  return cached.channels[idx]
}

function findChannel(channels, query) {
  const wanted = squash(query)
  if (!wanted) return null
  return (
    channels.find(channel => channel.key === wanted) ||
    channels.find(channel => channel.key.startsWith(wanted)) ||
    channels.find(channel => channel.key.includes(wanted)) ||
    null
  )
}

async function resolveChannel(query) {
  const cleanQuery = String(query || '').trim()
  if (/^https?:\/\/\S+$/i.test(cleanQuery)) {
    return {
      name: cleanQuery.slice(0, tv.maxNameLength),
      key: '',
      country: 'xx',
      url: cleanQuery,
      referrer: '',
      userAgent: ''
    }
  }
  const channel = findChannel(await loadChannels(), cleanQuery)
  if (!channel) throw new Error('No channel found for "' + cleanQuery + '".')
  return channel
}

function isLikelyStreamResponse(res, url) {
  if (!res || !res.ok) return false
  const ct = String((res.headers && res.headers.get('content-type')) || '').toLowerCase()
  if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) {
    return false
  }
  if (
    ct.includes('mpegurl') ||
    ct.includes('mp2t') ||
    ct.includes('octet-stream') ||
    ct.includes('video/') ||
    ct.includes('audio/') ||
    ct.includes('dash+xml') ||
    ct.includes('f4m')
  ) {
    return true
  }
  return /\.(m3u8|ts|m4s|mp4|mpd)(\?.*)?$/i.test(String(url || ''))
}

// Accepts a channel object (uses its own referrer / user-agent) or a plain URL.
async function probeStream(target) {
  const url = typeof target === 'string' ? target.trim() : String((target && target.url) || '').trim()
  if (!/^https?:\/\//i.test(url)) return false
  const headers = {
    'User-Agent': (target && target.userAgent) || tv.userAgent,
    Accept: '*/*',
    Connection: 'keep-alive'
  }
  if (target && target.referrer) headers.Referer = target.referrer
  try {
    const res = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(tv.probeTimeoutMs)
    })
    const ok = isLikelyStreamResponse(res, res.url || url)
    try {
      if (res.body) await res.body.cancel()
    } catch (err) {}
    return ok
  } catch (err) {
    return false
  }
}

// Name search used by ".tv search <text>": every word must appear in the channel name.
function searchChannels(channels, query, limit = 50) {
  const words = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .map(squash)
    .filter(Boolean)
  if (!words.length) return []
  const found = []
  channels.forEach((channel, index) => {
    if (words.every(w => channel.key.includes(w))) found.push({ channel, index })
  })
  const rank = ({ channel }) => (channel.key.startsWith(words[0]) ? 0 : 1)
  found.sort((x, y) => rank(x) - rank(y) || x.channel.key.length - y.channel.key.length)
  return found.slice(0, limit)
}

const FLAGGED = /\[(not 24\/7|geo-blocked)\]|\(DVR\)/i

// Channels flagged by the catalogue as unreliable ("[Not 24/7]", "[Geo-blocked]", DVR copies).
function isFlagged(channel) {
  return FLAGGED.test(String((channel && channel.name) || ''))
}

const heightOf = channel => {
  const m = /\b(\d{3,4})p\b/i.exec(String((channel && channel.name) || ''))
  return Number(m ? m[1] : 0) || 0
}

// Direct lookup by catalogue index (the same index used by ".tvpick <version> <index>").
// Pass the version to read from the previous list if the catalogue was just updated.
function channelAt(index, version) {
  let src = global.waTvPlaylist
  if (version !== undefined && src && String(src.at) !== String(version)) {
    const prev = global.waTvPrev
    if (prev && String(prev.at) === String(version)) src = prev
  }
  const list = src && src.channels
  const idx = Number(index)
  if (!list || !Number.isInteger(idx) || idx < 0 || idx >= list.length) return null
  return list[idx]
}

// Best channels of one country (reliable ones first, then by resolution).
function topOfCountry(channels, code, limit = 5) {
  const wanted = normalizeCountry(code)
  const seen = new Set()
  return channels
    .filter(channel => normalizeCountry(channel.country) === wanted)
    .sort((a, b) => isFlagged(a) - isFlagged(b) || heightOf(b) - heightOf(a) || a.name.localeCompare(b.name))
    .filter(channel => !seen.has(channel.key) && seen.add(channel.key))
    .slice(0, limit)
}

// Failover ring: backup channels from the SAME country as `current`, best first.
//   1. another source of the same channel  2. same resolution (no call rebuild needed)
//   3. not flagged  4. higher resolution.   Channels without a country have no ring.
// qualityOf(channel) -> label such as "720p" (supplied by the plugin).
function rankFailover(channels, current, { limit = 5, exclude = new Set(), qualityOf = () => '' } = {}) {
  const country = normalizeCountry(current && current.country)
  if (country === 'xx') return []
  const wantQuality = qualityOf(current)
  const out = []
  const urls = new Set()
  for (const channel of channels) {
    if (normalizeCountry(channel.country) !== country) continue
    if (channel.url === current.url || exclude.has(channel.url) || urls.has(channel.url)) continue
    urls.add(channel.url)
    out.push(channel)
  }
  const score = channel =>
    (channel.key === current.key ? 0 : 4) +
    (qualityOf(channel) === wantQuality ? 0 : 2) +
    (isFlagged(channel) ? 1 : 0)
  out.sort((a, b) => score(a) - score(b) || heightOf(b) - heightOf(a) || a.name.localeCompare(b.name))
  return out.slice(0, Math.max(0, limit))
}

export {
  isFlagged,
  channelAt,
  topOfCountry,
  rankFailover,
  searchChannels,
  loadChannels,
  refreshChannels,
  tvStatus,
  channelVersion,
  pickChannel,
  resolveChannel,
  probeStream
}