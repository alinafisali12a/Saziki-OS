import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import * as tvSource from '../lib/tv.js'
import logger from '../lib/print.js'

const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg')
const FAV_PATH = path.join(process.cwd(), 'database', 'tv-favorites.json')

const VIDEO_FX_PRESETS = {
  normal: { label: 'Normal (Zero-Copy)', vf: null },
  vivid: { label: 'Vivid Boost', vf: 'eq=contrast=1.12:saturation=1.35:brightness=0.02' },
  cinema: { label: 'Cinema Grade', vf: 'eq=contrast=1.18:saturation=0.88:gamma=0.95' },
  sharp: { label: 'Crystal Sharp', vf: 'unsharp=5:5:1.0:5:5:0.0' },
  bw: { label: 'Monochrome B&W', vf: 'hue=s=0,eq=contrast=1.15' },
  night: { label: 'Night Vision', vf: 'eq=brightness=0.08:contrast=1.10:gamma=1.25' }
}

function loadFavoritesDisk() {
  try {
    if (fs.existsSync(FAV_PATH)) {
      const raw = JSON.parse(fs.readFileSync(FAV_PATH, 'utf8'))
      if (raw && typeof raw === 'object') return new Map(Object.entries(raw))
    }
  } catch {}
  return new Map()
}

if (!(global.waTvSessions instanceof Map)) global.waTvSessions = new Map()
if (!(global.waTvFavorites instanceof Map)) global.waTvFavorites = loadFavoritesDisk()

const tv = {
  defaultResolution: '720p',
  maxResolution: 1080,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0',
  titleLength: 24,
  pageSize: 50,
  homeCountries: ['ma', 'dz', 'tn', 'eg', 'sa', 'ae', 'qa', 'fr', 'es', 'gb', 'us', 'tr'],
  homePerCountry: 6,
  joinWaitMs: 10 * 60_000,
  writerRetryLimit: 5,
  writerRetryDelayMs: 2000,
  pipeReleaseDelayMs: 1000,
  prebufferMs: 3000,
  prebufferBytes: 2 * 1024 * 1024,
  relayBufferBytes: 6 * 1024 * 1024,
  loadTimeoutMs: 25_000,
  voteWindowMs: Number(process.env.TV_VOTE_WINDOW_MS) || 30_000,
  voteMinVotes: Number(process.env.TV_VOTE_MIN) || 3,
  detectorEnabled: process.env.TV_DETECTOR !== '0',
  detectorStartDelayMs: Number(process.env.TV_DETECTOR_DELAY_MS) || 8_000,
  detectorRestartLimit: 3,
  freezeFailoverSec: Number(process.env.TV_FREEZE_SEC) || 12,
  blackFailoverSec: Number(process.env.TV_BLACK_SEC) || 12,
  telemetryEnabled: process.env.TV_TELEMETRY !== '0',
  telemetryTimeoutMs: 10_000,
  failoverSize: Number(process.env.TV_FAILOVER_SIZE) || 5,
  failoverProbeMs: 12_000,
  relayBufferBytes: 4 * 1024 * 1024,
  regionNames: new Intl.DisplayNames(['en'], { type: 'region' }),
  sessions: global.waTvSessions,
  favorites: global.waTvFavorites
}

// ============================================================================
// UI & FORMATTING HELPERS
// ============================================================================

function skipQuota(m, extra) {
  if (m) m.skipLimit = true
  if (typeof extra?.skipLimit === 'function') extra.skipLimit()
}

function buildBar(current, total, length = 10) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, current / total)) : 0
  const filled = Math.round(ratio * length)
  return '▰'.repeat(filled) + '▱'.repeat(Math.max(0, length - filled))
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = n => String(n).padStart(2, '0')
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

function signalScoreFromLatency(latencyMs) {
  if (!latencyMs || latencyMs <= 0) return { score: 80, label: 'Good' }
  if (latencyMs < 600) return { score: 100, label: 'Excellent' }
  if (latencyMs < 1400) return { score: 85, label: 'Strong' }
  if (latencyMs < 2500) return { score: 65, label: 'Moderate' }
  return { score: 40, label: 'Weak' }
}

// ============================================================================
// FAVORITES STORAGE
// ============================================================================

function saveFavoritesDisk() {
  try {
    const dir = path.dirname(FAV_PATH)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const obj = Object.fromEntries(tv.favorites.entries())
    fs.writeFileSync(FAV_PATH, JSON.stringify(obj, null, 2), 'utf8')
  } catch {}
}

function getChatFavorites(chatId) {
  return tv.favorites.get(chatId) || []
}

function addChatFavorite(chatId, channel) {
  const list = getChatFavorites(chatId).filter(item => item.url !== channel.url)
  list.unshift({
    name: channel.name,
    url: channel.url,
    country: channel.country || 'xx',
    key: channel.key || channel.name
  })
  tv.favorites.set(chatId, list.slice(0, 12))
  saveFavoritesDisk()
}

function removeChatFavorite(chatId, query) {
  const list = getChatFavorites(chatId)
  const q = String(query || '').trim().toLowerCase()
  const filtered = list.filter((item, idx) => {
    if (/^\d+$/.test(q) && Number(q) === idx + 1) return false
    return !item.name.toLowerCase().includes(q) && item.url.toLowerCase() !== q
  })
  const removed = list.length - filtered.length
  tv.favorites.set(chatId, filtered)
  saveFavoritesDisk()
  return removed
}

// ============================================================================
// CORE CATALOG & COUNTRY HELPERS
// ============================================================================

async function withSource(task) {
  try {
    return await task(tvSource)
  } catch (err) {
    throw err?.message || String(err)
  }
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)
    timer.unref?.()
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

function countryCode(input) {
  const raw = typeof input === 'string' ? input : input?.country
  const code = String(raw || 'xx').trim().toLowerCase()
  if (!/^[a-z]{2}$/.test(code)) return 'xx'
  return code === 'uk' ? 'gb' : code
}

function countryName(code) {
  const clean = countryCode(code)
  if (clean === 'xx') return 'International'
  const upper = clean.toUpperCase()
  try {
    return tv.regionNames.of(upper) || upper
  } catch {
    return upper
  }
}

function countryFlag(code) {
  const clean = countryCode(code)
  if (clean === 'xx') return '🌐'
  const upper = clean.toUpperCase()
  const offset = 0x1f1a5
  return String.fromCodePoint(...[...upper].map(ch => offset + ch.charCodeAt(0)))
}

function countryLabel(code) {
  return `${countryFlag(code)} ${countryName(code)}`.trim()
}

function listEntries(channels, filter) {
  const cleanFilter = String(filter || '').trim().toLowerCase()
  const matches = entry => {
    if (!cleanFilter) return true
    if (cleanFilter.length === 2) {
      const norm = cleanFilter === 'uk' ? 'gb' : cleanFilter
      return countryCode(entry.channel) === norm
    }
    return entry.country.toLowerCase().includes(cleanFilter) || countryCode(entry.channel) === cleanFilter
  }
  return channels
    .map((channel, index) => ({ channel, index, country: countryName(channel.country) }))
    .filter(matches)
    .sort((a, b) => a.country.localeCompare(b.country) || a.channel.name.localeCompare(b.channel.name))
}

function channelQuality(channel) {
  if (/^https?:\/\//i.test(channel?.name || '')) return tv.defaultResolution
  const match = /\b(\d{3,4})p\b/i.exec(channel?.name || '')
  if (!match) return tv.defaultResolution
  return `${Math.min(Number(match[1]), tv.maxResolution)}p`
}

function videoConfigOf(quality) {
  const height = parseInt(quality, 10) || 720
  return { width: Math.round((height * 16) / 9 / 2) * 2, height, frameRate: 30 }
}

function countryRows(channels) {
  const totals = new Map()
  for (const channel of channels) {
    const code = countryCode(channel)
    totals.set(code, (totals.get(code) || 0) + 1)
  }
  return [...totals]
    .map(([code, total]) => ({ code, name: countryName(code), total }))
    .sort((x, y) => x.name.localeCompare(y.name))
}

function isCountryQuery(channels, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return false
  const norm = q === 'uk' ? 'gb' : q
  return channels.some(
    channel => countryCode(channel) === norm || countryName(channel.country).toLowerCase() === q
  )
}

function exactCountryEntries(channels, query) {
  const q = String(query || '').trim().toLowerCase()
  const norm = q === 'uk' ? 'gb' : q
  return listEntries(channels, '').filter(
    ({ channel, country }) => countryCode(channel) === norm || country.toLowerCase() === q
  )
}

async function loadCatalog() {
  return withSource(async source => ({
    channels: await source.loadChannels(),
    version: source.channelVersion()
  }))
}

async function sendSelect(conn, m, { heading, detail, footer, buttonText, sectionTitle, rows, sections }) {
  const finalSections = (sections || [{ title: sectionTitle, rows }]).map(sec => ({
    title: String(sec.title || 'Menu').slice(0, tv.titleLength),
    rows: (sec.rows || []).map(row => ({
      ...row,
      title: String(row.title || '').slice(0, tv.titleLength)
    }))
  }))
  await conn.sendButton(
    m.chat,
    {
      text: `${heading}\n\n${detail}`,
      ...(footer ? { footer } : {}),
      nativeFlow: [{ text: buttonText, sections: finalSections }]
    },
    m.raw
  )
}

function qualityHeight(channel) {
  const match = /\b(\d{3,4})p\b/i.exec(channel?.name || '')
  return match ? Number(match[1]) : 0
}

// ============================================================================
// INTERACTIVE MENUS & LISTS
// ============================================================================

async function sendHomeList(m, { conn, usedPrefix }) {
  const { channels, version } = await loadCatalog()
  const allCountries = countryRows(channels)
  const byCountry = new Map()

  channels.forEach((channel, index) => {
    const code = countryCode(channel)
    if (!byCountry.has(code)) byCountry.set(code, [])
    byCountry.get(code).push({ channel, index })
  })

  const activeSession = tv.sessions.get(m.chat)
  const favs = getChatFavorites(m.chat)
  const sections = []

  const quickRows = [
    {
      header: 'Morocco Live Channels',
      title: `${countryFlag('ma')} Morocco (${(byCountry.get('ma') || []).length})`.slice(0, tv.titleLength),
      description: `Browse Morocco channels (${usedPrefix}tv ma)`,
      id: `${usedPrefix}tv ma`
    },
    {
      header: 'Global Country Directory',
      title: `🌍 All Countries (${allCountries.length})`.slice(0, tv.titleLength),
      description: `Open full international directory (${usedPrefix}tv countries)`,
      id: `${usedPrefix}tv countries`
    },
    {
      header: 'Lucky Channel Surf',
      title: '🎲 Random Live Channel'.slice(0, tv.titleLength),
      description: `Pick and verify a random live stream (${usedPrefix}tv random)`,
      id: `${usedPrefix}tv random`
    }
  ]

  if (activeSession && !activeSession.closed) {
    quickRows.unshift({
      header: 'Active Broadcast Remote',
      title: '🎛️ Open Live TV Remote'.slice(0, tv.titleLength),
      description: `Control ${activeSession.channel.name} (${usedPrefix}tv remote)`,
      id: `${usedPrefix}tv remote`
    })
  }

  sections.push({
    title: 'Quick Navigation'.slice(0, tv.titleLength),
    rows: quickRows
  })

  if (favs.length) {
    const favRows = favs.slice(0, 8).map(fav => ({
      header: `${countryFlag(fav.country)} Favorite Channel`,
      title: String(fav.name || '').slice(0, tv.titleLength),
      description: `Stream saved favorite (${usedPrefix}tv ${fav.name})`,
      id: `${usedPrefix}tv ${fav.name}`
    }))
    sections.push({
      title: '⭐ Saved Favorites'.slice(0, tv.titleLength),
      rows: favRows
    })
  }

  for (const code of tv.homeCountries) {
    const all = byCountry.get(code)
    if (!all?.length) continue

    const good = all.filter(e => !/\[(not 24\/7|geo-blocked)\]|\(DVR\)/i.test(e.channel.name))
    const pool = [...(good.length ? good : all)].sort(
      (a, b) => qualityHeight(b.channel) - qualityHeight(a.channel) || a.channel.name.localeCompare(b.channel.name)
    )

    const seenNames = new Set()
    const unique = pool.filter(e => !seenNames.has(e.channel.key) && seenNames.add(e.channel.key))

    const rows = unique.slice(0, tv.homePerCountry).map(({ channel, index }) => ({
      header: countryLabel(code),
      title: String(channel.name || '').slice(0, tv.titleLength),
      description: `Live Stream · ${channelQuality(channel)}`,
      id: `${usedPrefix}tvpick ${version} ${index}`
    }))

    rows.push({
      header: `Full ${countryName(code)} Lineup`,
      title: `View All (${all.length})`.slice(0, tv.titleLength),
      description: `Browse all ${countryName(code)} channels (${usedPrefix}tv ${code})`,
      id: `${usedPrefix}tv list ${code}`
    })

    sections.push({
      title: `${countryFlag(code)} ${countryName(code)}`.slice(0, tv.titleLength),
      rows
    })
  }

  if (sections.length <= 1) return sendCountryList(m, { conn, usedPrefix })

  const introText = [
    '⌘ *𝗦𝗔𝗭𝗜𝗞𝗜 𝗟𝗜𝗩𝗘 𝗧𝗩 𝗛𝗨𝗕* ⌘',
    '',
    '✦ *𝗖𝗔𝗧𝗔𝗟𝗢𝗚 𝗢𝗩𝗘𝗥𝗩𝗜𝗘𝗪*',
    `> ✦ *Total Channels:* ${channels.length.toLocaleString()} live feeds`,
    `> ◈ *Global Coverage:* ${allCountries.length} countries`,
    `> ◈ *Saved Favorites:* ${favs.length} channel(s)`,
    ...(activeSession && !activeSession.closed
      ? [`> ✦ *Now Playing:* ${activeSession.channel.name} (${activeSession.quality})`]
      : []),
    '',
    '✦ *𝗤𝗨𝗜𝗖𝗞 𝗖𝗢𝗠𝗠𝗔𝗡𝗗𝗦*',
    `> ◈ *Country Lineup:* *${usedPrefix}tv ma* · *${usedPrefix}tv fr* · *${usedPrefix}tv us*`,
    `> ◈ *Search Stream:* *${usedPrefix}tv search <name>*`,
    `> ◈ *Channel Surf:* *${usedPrefix}tv random* · *${usedPrefix}tv next* · *${usedPrefix}tv back*`,
    `> ◈ *Live Media:* *${usedPrefix}tv snap* · *${usedPrefix}tv clip 10* · *${usedPrefix}tv remote*`,
    '',
    '▷ _Select a channel or country from the interactive guide below_'
  ].join('\n')

  await conn.sendButton(
    m.chat,
    {
      text: introText,
      footer: `${usedPrefix}tv <country> · ${usedPrefix}tv search <query> · ${usedPrefix}tv remote`,
      nativeFlow: [{ text: '📺 Open Live TV Guide', sections }]
    },
    m.raw
  )
}

async function sendCountryList(m, { conn, usedPrefix }, page = 1) {
  const { channels } = await loadCatalog()
  const countries = countryRows(channels)
  if (!countries.length) throw 'No channels are currently loaded in the catalog.'

  const pages = Math.max(1, Math.ceil(countries.length / tv.pageSize))
  const current = Math.min(Math.max(1, page), pages)
  const slice = countries.slice((current - 1) * tv.pageSize, current * tv.pageSize)

  const rows = slice.map(country => ({
    header: `${country.total} Live Channel(s)`,
    title: `${countryFlag(country.code)} ${country.name}`.slice(0, tv.titleLength),
    description: `Open ${country.name} lineup (${usedPrefix}tv ${country.code})`,
    id: `${usedPrefix}tv ${country.code}`
  }))

  if (current < pages) {
    rows.push({
      header: 'Directory Pagination',
      title: `Next Page (${current + 1}/${pages})`.slice(0, tv.titleLength),
      description: `${countries.length} countries available`,
      id: `${usedPrefix}tv countries ${current + 1}`
    })
  }

  await sendSelect(conn, m, {
    heading: '⌘ *𝗚𝗟𝗢𝗕𝗔𝗟 𝗧𝗩 𝗗𝗜𝗥𝗘𝗖𝗧𝗢𝗥𝗬* ⌘',
    detail: [
      `> ✦ *Available Regions:* ${countries.length} countries`,
      `> ◈ *Directory Page:* ${current} / ${pages}`,
      '',
      `▷ _Select a region below or type ${usedPrefix}tv <country_code> directly_`
    ].join('\n'),
    footer: `Example: ${usedPrefix}tv ma · ${usedPrefix}tv gb · ${usedPrefix}tv us`,
    buttonText: '🌍 Select Region',
    sectionTitle: 'Countries',
    rows
  })
}

async function sendChannelSelect(m, { conn, usedPrefix }, entries, version, titleLabel, { page = 1, filter = '' } = {}) {
  if (!entries.length) throw 'No channels matched your filter criteria.'
  const pages = Math.max(1, Math.ceil(entries.length / tv.pageSize))
  const current = Math.min(Math.max(1, page), pages)
  const slice = entries.slice((current - 1) * tv.pageSize, current * tv.pageSize)
  const countries = [...new Set(slice.map(entry => entry.country))]

  const rows = slice.map(({ channel, index }) => ({
    header: `${countryFlag(channel.country)} ${countryName(channel.country)}`,
    title: String(channel.name || '').slice(0, tv.titleLength),
    description: `Watch Live in ${channelQuality(channel)}`,
    id: `${usedPrefix}tvpick ${version} ${index}`
  }))

  if (current < pages && filter) {
    rows.push({
      header: 'Channel Pagination',
      title: `Next Page (${current + 1}/${pages})`.slice(0, tv.titleLength),
      description: `${entries.length} matching channels`,
      id: `${usedPrefix}tv list ${filter} ${current + 1}`
    })
  }

  await sendSelect(conn, m, {
    heading: '⌘ *𝗖𝗛𝗔𝗡𝗡𝗘𝗟 𝗚𝗨𝗜𝗗𝗘* ⌘',
    detail: [
      `> ✦ *Filter:* ${titleLabel}`,
      `> ◈ *Matching Streams:* ${entries.length} channel(s)`,
      `> ◈ *Page:* ${current} / ${pages}`,
      '',
      '▷ _Select a channel from the drawer below to launch the live broadcast_'
    ].join('\n'),
    footer: `${usedPrefix}tv countries · ${usedPrefix}tv search <name>`,
    buttonText: '📺 Choose Channel',
    sectionTitle: (countries.length === 1 ? countries[0] : 'Channels').slice(0, tv.titleLength),
    rows
  })
}

// ============================================================================
// VOIP & FIFO STREAM PIPELINE
// ============================================================================

async function voipOf(conn) {
  const existing = conn?.voipInstance || conn?.voip || global.voip
  if (existing?.listen) return existing

  const voipMod = await import(new URL('../lib/voip.js', import.meta.url).href)
  const instance = voipMod.getVoip?.() || (conn ? voipMod.bindVoip?.(conn) : null)

  if (!instance) {
    throw 'VoIP engine is not initialized yet. Ensure bindVoip(conn) runs when the socket connects.'
  }

  if (typeof instance.listen === 'function') {
    await instance.listen()
  }

  if (conn) conn.voipInstance = instance
  return instance
}

// The ffmpeg writer pushes MPEG-TS (video + audio) into a tiny local TCP relay and the call engine
// reads it from tcp://127.0.0.1:<port> with embeddedAudio, so the channel has picture AND sound.
function flushHeld(pipe) {
  if (!pipe.released && pipe.heldBytes >= tv.prebufferBytes) pipe.released = true
  const socket = pipe.socket
  const ready = pipe.released && Boolean(socket) && !socket.destroyed
  while (ready && pipe.held.length > 0) {
    const chunk = pipe.held.shift()
    pipe.heldBytes -= chunk.length
    if (!socket.write(chunk)) break
  }
  const proc = pipe.writer
  if (!proc) return
  if (pipe.heldBytes > tv.relayBufferBytes) proc.stdout.pause()
  else if (pipe.heldBytes < tv.relayBufferBytes / 2) proc.stdout.resume()
}

function relayChunk(pipe, chunk) {
  if (!pipe.prebufferTimer && !pipe.released) {
    pipe.prebufferTimer = setTimeout(() => {
      pipe.released = true
      flushHeld(pipe)
    }, tv.prebufferMs)
    pipe.prebufferTimer.unref?.()
  }
  pipe.held.push(chunk)
  pipe.heldBytes += chunk.length
  flushHeld(pipe)
}

function openPipe() {
  return new Promise((resolve, reject) => {
    const pipe = { server: null, socket: null, writer: null, source: '', held: [], heldBytes: 0, released: false, prebufferTimer: null }
    const server = net.createServer(socket => {
      if (pipe.socket) pipe.socket.destroy()
      pipe.socket = socket
      socket.setNoDelay(true)
      socket.on('data', () => {})
      socket.on('error', () => {})
      socket.on('drain', () => flushHeld(pipe))
      socket.on('close', () => {
        if (pipe.socket === socket) pipe.socket = null
      })
      flushHeld(pipe)
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      server.on('error', () => {})
      pipe.server = server
      pipe.source = `tcp://127.0.0.1:${server.address().port}`
      resolve(pipe)
    })
  })
}

function killWriter(pipe) {
  const proc = pipe?.writer
  if (!proc) return
  pipe.writer = null
  try {
    proc.kill('SIGKILL')
  } catch {}
}

function closePipe(pipe) {
  if (!pipe) return
  killWriter(pipe)
  if (pipe.socket) pipe.socket.destroy()
  pipe.socket = null
  pipe.held = []
  pipe.heldBytes = 0
  clearTimeout(pipe.prebufferTimer)
  pipe.prebufferTimer = null
  try {
    pipe.server?.close()
  } catch {}
  pipe.server = null
}

function sendNote(session, text, extra = {}) {
  session.conn.sendMessage(session.chat, { text, ...extra }).catch(() => {})
}

function isUnsupportedVoipVideoError(err) {
  return /video is not supported by the built-in media engine/i.test(String(err?.message || err || ''))
}

async function sendVideoEngineFallback(conn, chat, channel, raw = null) {
  const url = String(channel?.url || '').trim()
  const text = [
    '〘 ⚠ 〙 *بث التلفاز عبر VoIP غير متاح حاليًا*',
    '',
    '> ◈ رابط HLS يعمل، لكن مكتبة VoIP المثبتة لا تحتوي على محرك فيديو فعلي.',
    '> ◈ لذلك تم إيقاف الجلسة قبل تشغيلها بدل إبقاء غرفة فاشلة أو إظهار خطأ داخلي.',
    '',
    `> ✦ *القناة:* ${channel?.name || 'Live TV'}`,
    ...(url ? [`> ◈ *رابط البث:* ${url}`] : []),
    '',
    '▷ _يلزم استبدال محرك الفيديو داخل @hiroosy/baileys-lite أو استخدام وسيلة بث أخرى لتشغيل الفيديو داخل VoIP._'
  ].join('\n')
  await conn.sendMessage(chat, { text }, raw?.key ? { quoted: raw } : {}).catch(() => {})
}

function liveStartArgs(url) {
  return /\.m3u8/i.test(url) ? ['-live_start_index', '-1'] : []
}

function track(session, proc) {
  if (!session || !proc) return proc
  session.procs.add(proc)
  const drop = () => session.procs.delete(proc)
  proc.once('close', drop)
  proc.once('error', drop)
  return proc
}

function killProcs(session) {
  for (const proc of session.procs) {
    try {
      proc.kill('SIGKILL')
    } catch {}
  }
  session.procs.clear()
}

function inputArgsOf(channel) {
  return [
    '-user_agent',
    channel?.userAgent || tv.userAgent,
    ...(channel?.referrer ? ['-referer', channel.referrer] : [])
  ]
}

function videoCodecArgsOf(session) {
  const fxKey = session?.fxMode || 'normal'
  const preset = VIDEO_FX_PRESETS[fxKey]
  if (!preset?.vf) {
    return ['-c:v', 'copy']
  }
  return [
    '-vf',
    preset.vf,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30'
  ]
}

function spawnWriter(session, pipe, channel) {
  const url = channel.url
  const proc = spawn(
    FFMPEG,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      ...inputArgsOf(channel),
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '5',
      ...liveStartArgs(url),
      '-i',
      url,
      '-fflags',
      '+discardcorrupt',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-sn',
      '-dn',
      ...videoCodecArgsOf(session),
      '-c:a',
      'copy',
      '-mpegts_flags',
      '+resend_headers',
      '-pat_period',
      '0.2',
      '-flush_packets',
      '1',
      '-f',
      'mpegts',
      'pipe:1'
    ],
    { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
  )
  proc.unref?.()
  pipe.writer = proc
  proc.stdout.on('data', chunk => {
    if (pipe.writer === proc) relayChunk(pipe, chunk)
  })
  proc.stdout.on('error', () => {})
  const exited = () => {
    if (pipe.writer !== proc) return
    pipe.writer = null
    if (session.closed || session.pipe !== pipe) return
    session.writerRetries += 1
    if (session.writerRetries > tv.writerRetryLimit) {
      failoverSession(session, 'stream dropped', { stopWhenExhausted: true }).catch(() => {})
      return
    }
    const timer = setTimeout(() => {
      if (!session.closed && session.pipe === pipe && !pipe.writer) spawnWriter(session, pipe, channel)
    }, tv.writerRetryDelayMs)
    timer.unref?.()
  }
  proc.on('close', exited)
  proc.on('error', exited)
  return proc
}

function startWriter(session) {
  const pipe = session.pipe
  if (!pipe || pipe.writer || session.closed) return
  spawnWriter(session, pipe, session.channel)
}

// ============================================================================
// SIDE-CAR FREEZE & BLACK-FRAME DETECTOR
// ============================================================================

const DETECT_FILTER =
  'fps=1,scale=160:-2,blackdetect=d=1:pix_th=0.10,' +
  'metadata=mode=print:key=lavfi.black_start,metadata=mode=print:key=lavfi.black_end,' +
  'freezedetect=n=-50dB:d=2'

function stopDetector(session) {
  const det = session.detector
  if (!det) return
  session.detector = null
  det.stopped = true
  clearTimeout(det.startTimer)
  clearTimeout(det.restartTimer)
  for (const timer of det.alarms.values()) clearTimeout(timer)
  det.alarms.clear()
  try {
    det.proc?.kill('SIGKILL')
  } catch {}
  det.proc = null
}

function startDetector(session) {
  stopDetector(session)
  if (!tv.detectorEnabled || session.closed || !session.connected) return
  const det = {
    url: session.channel.url,
    proc: null,
    stopped: false,
    restarts: 0,
    startTimer: null,
    restartTimer: null,
    alarms: new Map()
  }
  session.detector = det
  det.startTimer = setTimeout(() => launchDetector(session, det), tv.detectorStartDelayMs)
  det.startTimer.unref?.()
}

function armAlarm(session, det, kind) {
  if (det.alarms.has(kind)) return
  const seconds = kind === 'freeze' ? tv.freezeFailoverSec : tv.blackFailoverSec
  const timer = setTimeout(() => {
    det.alarms.delete(kind)
    onDetectorTrigger(session, det, kind).catch(() => {})
  }, seconds * 1000)
  timer.unref?.()
  det.alarms.set(kind, timer)
}

function clearAlarm(det, kind) {
  clearTimeout(det.alarms.get(kind))
  det.alarms.delete(kind)
}

function handleDetectorLine(session, det, line) {
  if (det.stopped || session.detector !== det || session.closed) return
  if (/lavfi\.freezedetect\.freeze_start/.test(line)) armAlarm(session, det, 'freeze')
  else if (/lavfi\.freezedetect\.freeze_end/.test(line)) clearAlarm(det, 'freeze')
  else if (/lavfi\.black_start=/.test(line)) armAlarm(session, det, 'blackframe')
  else if (/lavfi\.black_end=/.test(line)) clearAlarm(det, 'blackframe')
}

function launchDetector(session, det) {
  if (det.stopped || session.closed || session.detector !== det || session.switching) {
    if (!det.stopped && !session.closed && session.detector === det) {
      det.startTimer = setTimeout(() => launchDetector(session, det), 3000)
      det.startTimer.unref?.()
    }
    return
  }
  const channel = session.channel
  const proc = spawn(
    FFMPEG,
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-threads',
      '1',
      ...inputArgsOf(channel),
      '-rw_timeout',
      '15000000',
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '5',
      ...liveStartArgs(channel.url),
      '-i',
      channel.url,
      '-an',
      '-sn',
      '-dn',
      '-vf',
      DETECT_FILTER,
      '-f',
      'null',
      '-'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  )
  proc.unref?.()
  proc.stderr?.unref?.()
  det.proc = proc
  let buffer = ''
  proc.stderr.on('data', chunk => {
    buffer += chunk
    const lines = buffer.split(/[\r\n]+/)
    buffer = lines.pop() || ''
    if (buffer.length > 4096) buffer = ''
    for (const line of lines) handleDetectorLine(session, det, line)
  })
  proc.stderr.on('error', () => {})
  const ended = () => {
    if (det.proc !== proc) return
    det.proc = null
    if (det.stopped || session.closed || session.detector !== det) return
    for (const kind of [...det.alarms.keys()]) clearAlarm(det, kind)
    if (det.restarts >= tv.detectorRestartLimit) return
    det.restarts += 1
    det.restartTimer = setTimeout(() => launchDetector(session, det), 5000)
    det.restartTimer.unref?.()
  }
  proc.on('close', ended)
  proc.on('error', ended)
}

async function onDetectorTrigger(session, det, kind) {
  if (det.stopped || session.closed || session.detector !== det) return
  const result = await failoverSession(session, kind)
  if (det.stopped || session.closed || session.detector !== det) return
  if (result === 'busy') return armAlarm(session, det, kind)
  if (result === 'none') {
    sendNote(
      session,
      `〘 ⚠ 〙 *Stream Alert*\n\n> ◈ The video feed appears ${kind === 'freeze' ? 'frozen' : 'black'} and no verified backup channel is available.`
    )
    stopDetector(session)
  }
}

// ============================================================================
// STREAM TELEMETRY INSPECTOR
// ============================================================================

function ffprobeBin() {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH
  return /ffmpeg$/i.test(FFMPEG) ? FFMPEG.replace(/ffmpeg$/i, 'ffprobe') : 'ffprobe'
}

function capture(session, cmd, args, timeoutMs) {
  return new Promise(resolve => {
    const startedAt = Date.now()
    let out = ''
    let err = ''
    let done = false
    let proc
    const finish = result => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        proc?.kill('SIGKILL')
      } catch {}
      resolve({ ...result, out, err, ms: Date.now() - startedAt })
    }
    try {
      proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch {
      return resolve({ ok: false, missing: true, out, err, ms: 0 })
    }
    proc.unref?.()
    proc.stdout.unref?.()
    proc.stderr.unref?.()
    track(session, proc)
    const timer = setTimeout(() => finish({ ok: false, timedOut: true }), timeoutMs)
    timer.unref?.()
    proc.stdout.on('data', chunk => {
      if (out.length < 65536) out += chunk
    })
    proc.stderr.on('data', chunk => {
      if (err.length < 65536) err += chunk
    })
    proc.stdout.on('error', () => {})
    proc.stderr.on('error', () => {})
    proc.on('error', e => finish({ ok: false, missing: e?.code === 'ENOENT' }))
    proc.on('close', code => finish({ ok: code === 0 }))
  })
}

const parseFps = value => {
  const [a, b] = String(value || '').split('/').map(Number)
  if (!a || !b) return Number.isFinite(a) && a > 0 && !b ? a : 0
  return a / b
}

function describeContainer(formatName, url) {
  const name = String(formatName || '').toLowerCase()
  if (name.includes('hls') || /\.m3u8(\?|$)/i.test(url)) return 'HLS'
  if (name.includes('dash') || /\.mpd(\?|$)/i.test(url)) return 'DASH'
  if (name.includes('mpegts')) return 'MPEG-TS'
  if (name) return name.split(',')[0].toUpperCase()
  return 'HTTP'
}

function telemetryFromProbe(json, channel, ms) {
  const streams = Array.isArray(json?.streams) && json.streams.length
    ? json.streams
    : (Array.isArray(json?.programs) ? json.programs : []).flatMap(program => program?.streams || [])
  const video = streams.find(x => x.codec_type === 'video')
  const audio = streams.find(x => x.codec_type === 'audio')
  if (!video && !audio) return null
  const fps = video ? parseFps(video.avg_frame_rate) || parseFps(video.r_frame_rate) : 0
  return {
    video: video
      ? {
          codec: (video.codec_name || '?').toUpperCase(),
          width: video.width || 0,
          height: video.height || 0,
          fps: fps ? Math.round(fps * 10) / 10 : 0
        }
      : null,
    audio: audio
      ? {
          codec: (audio.codec_name || '?').toUpperCase(),
          channels: audio.channels || 0,
          rate: Number(audio.sample_rate) || 0
        }
      : null,
    container: describeContainer(json?.format?.format_name, channel.url),
    protocol: (/^(\w+):/.exec(channel.url)?.[1] || 'http').toUpperCase(),
    latencyMs: ms
  }
}

function telemetryFromFfmpegText(text, channel, ms) {
  const video = /Stream #\d+:\d+[^\n]*?: Video: (\w+)[^\n]*?,\s*(\d{2,5})x(\d{2,5})[^\n]*?(?:,\s*([\d.]+) fps)?/.exec(text)
  const audio = /Stream #\d+:\d+[^\n]*?: Audio: (\w+)[^\n]*?,\s*(\d+) Hz,\s*([^,\n]+)/.exec(text)
  if (!video && !audio) return null
  const fmt = /Input #0, ([^,]+),/.exec(text)?.[1]
  const channelsText = audio?.[3] || ''
  const channels =
    /(\d+) channels/.exec(channelsText)?.[1] ||
    (/^mono/.test(channelsText) ? 1 : /^stereo/.test(channelsText) ? 2 : 0)
  return {
    video: video
      ? { codec: video[1].toUpperCase(), width: Number(video[2]), height: Number(video[3]), fps: Number(video[4]) || 0 }
      : null,
    audio: audio
      ? { codec: audio[1].toUpperCase(), channels: Number(channels) || 0, rate: Number(audio[2]) || 0 }
      : null,
    container: describeContainer(fmt, channel.url),
    protocol: (/^(\w+):/.exec(channel.url)?.[1] || 'http').toUpperCase(),
    latencyMs: ms
  }
}

async function probeTelemetry(session, channel) {
  const timeoutMs = tv.telemetryTimeoutMs
  const common = [...inputArgsOf(channel), '-rw_timeout', String(Math.max(1, timeoutMs - 1000) * 1000)]
  try {
    const res = await capture(
      session,
      ffprobeBin(),
      [
        '-v',
        'error',
        ...common,
        '-probesize',
        '1000000',
        '-analyzeduration',
        '2000000',
        '-print_format',
        'json',
        '-show_entries',
        'stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,channels,sample_rate:format=format_name',
        '-i',
        channel.url
      ],
      timeoutMs
    )
    if (res.ok) {
      const parsed = telemetryFromProbe(JSON.parse(res.out || '{}'), channel, res.ms)
      if (parsed) return parsed
    }
    if (res.timedOut) return null
    if (!res.missing && !res.ok) return null
    const alt = await capture(
      session,
      FFMPEG,
      ['-hide_banner', '-nostdin', ...common, '-probesize', '1000000', '-analyzeduration', '2000000', '-i', channel.url],
      timeoutMs
    )
    return telemetryFromFfmpegText(alt.err, channel, alt.ms)
  } catch {
    return null
  }
}

function collectTelemetry(session) {
  if (!tv.telemetryEnabled || session.closed) return
  const channel = session.channel
  const token = ++session.telemetryToken
  probeTelemetry(session, channel)
    .then(result => {
      if (!result || session.closed || token !== session.telemetryToken || session.channel !== channel) return
      session.telemetry = result
      refreshTvStatus(session)
    })
    .catch(() => {})
}

// ============================================================================
// STATUS MONITOR CARD & LIFECYCLE
// ============================================================================

function telemetryLines(session) {
  const t = session.telemetry
  if (!t) return []
  const sig = signalScoreFromLatency(t.latencyMs)
  const lines = ['', '✦ *𝗦𝗧𝗥𝗘𝗔𝗠 𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*']
  if (t.video) {
    const size = t.video.width && t.video.height ? ` (${t.video.width}x${t.video.height})` : ''
    lines.push(`> ✦ *Video:* ${t.video.codec}${size}${t.video.fps ? ` @ ${t.video.fps}fps` : ''}`)
  }
  if (t.audio) {
    const ch = t.audio.channels ? ` · ${t.audio.channels}ch` : ''
    const hz = t.audio.rate ? ` · ${Math.round(t.audio.rate / 100) / 10}kHz` : ''
    lines.push(`> ◈ *Audio:* ${t.audio.codec}${ch}${hz}`)
  }
  lines.push(`> ◈ *Transport:* ${t.container} over ${t.protocol} (${t.latencyMs}ms)`)
  lines.push(`> ◈ *Signal:* ${buildBar(sig.score, 100, 10)} ${sig.score}% (${sig.label})`)
  return lines
}

function tvStatusLabel(session) {
  if (session.phase === 'closed') return `Ended (${session.endReason})`
  if (session.phase === 'reconnecting') {
    return session.reconnect?.attempt
      ? `Reconnecting (${session.reconnect.attempt}/${session.reconnect.max})...`
      : 'Reconnecting...'
  }
  if (session.phase === 'playing') return session.autoNote ? `LIVE · ${session.autoNote}` : 'LIVE ON AIR'
  return session.link ? 'Waiting for viewers to join...' : session.phase === 'ringing' ? 'Ringing...' : 'Initializing Call...'
}

function tvStatusText(session) {
  const flag = countryFlag(session.channel?.country)
  const region = countryName(session.channel?.country)
  const uptime = session.startedAt ? formatDuration(Date.now() - session.startedAt) : '00:00'
  const fxLabel = VIDEO_FX_PRESETS[session.fxMode || 'normal']?.label || 'Normal'

  const lines = [
    '⌘ *𝗟𝗜𝗩𝗘 𝗕𝗥𝗢𝗔𝗗𝗖𝗔𝗦𝗥 𝗠𝗢𝗡𝗜𝗧𝗢𝗥* ⌘'.replace('𝗕𝗥𝗢𝗔𝗗𝗖𝗔𝗦𝗥', '𝗕𝗥𝗢𝗔𝗗𝗖𝗔𝗦𝗧'),
    '',
    '✦ *𝗖𝗛𝗔𝗡𝗡𝗘𝗟 𝗜𝗡𝗙𝗢*',
    `> ✦ *Channel:* ${session.channel.name}`,
    `> ◈ *Region:* ${flag} ${region}`,
    `> ◈ *Target Profile:* ${session.quality} · ${fxLabel}`,
    `> ✦ *Status:* ${tvStatusLabel(session)}`,
    `> ◈ *Session Uptime:* ${uptime}`
  ]

  if (session.sleepUntil && session.phase !== 'closed') {
    const leftMin = Math.max(1, Math.ceil((session.sleepUntil - Date.now()) / 60_000))
    lines.push(`> ◈ *Sleep Timer:* ${leftMin} min remaining`)
  }

  if (session.phase !== 'closed' && session.link) {
    lines.push('', '✦ *𝗩𝗢𝗜𝗣 𝗥𝗢𝗢𝗠 𝗔𝗖𝗖𝗘𝗦𝗦*', `> ✦ *Join Link:* ${session.link.replace(/^https?:\/\//i, '')}`)
  }

  if (session.phase !== 'closed') {
    lines.push(...telemetryLines(session))
  }

  if (session.poll && session.phase !== 'closed') {
    const bar = buildBar(session.poll.votes.size, session.poll.needed, 8)
    lines.push(
      '',
      '✦ *𝗔𝗖𝗧𝗜𝗩𝗘 𝗖𝗛𝗔𝗡𝗡𝗘𝗟 𝗩𝗢𝗧𝗘*',
      `> ✦ *Target:* ${session.poll.channel.name}`,
      `> ◈ *Progress:* ${bar} (${session.poll.votes.size}/${session.poll.needed})`
    )
  }

  lines.push(
    '',
    session.phase === 'closed'
      ? '▷ _Broadcast ended · Send .tv to launch a new session_'
      : '▷ _Send .tv remote for live controls · .tv snap for frame capture_'
  )

  return lines.join('\n')
}

async function editTvStatus(session) {
  if (!session.statusKey) return
  try {
    await session.conn.sendMessage(session.chat, { text: tvStatusText(session), edit: session.statusKey })
  } catch {
    const sent = await session.conn.sendMessage(session.chat, { text: tvStatusText(session) })
    session.statusKey = sent?.key || session.statusKey
  }
}

function refreshTvStatus(session) {
  session.editChain = session.editChain.then(() => editTvStatus(session)).catch(() => {})
}

function releaseRetired(session) {
  const keep = []
  for (const pipe of session.retired) {
    if (pipe.source === session.loadedSource) keep.push(pipe)
    else closePipe(pipe)
  }
  session.retired = keep
}

function releasePipes(session) {
  const pipes = [...session.retired, session.pipe].filter(Boolean)
  session.retired = []
  session.pipe = null
  for (const pipe of pipes) closePipe(pipe)
}

function clearPoll(session) {
  const poll = session.poll
  if (!poll) return
  session.poll = null
  clearTimeout(poll.timer)
}

function clearSleepTimer(session) {
  if (session.sleepTimer) {
    clearTimeout(session.sleepTimer)
    session.sleepTimer = null
  }
  session.sleepUntil = 0
}

function finishTvSession(session, reason) {
  if (tv.sessions.get(session.chat) !== session) return
  tv.sessions.delete(session.chat)
  clearTimeout(session.waitTimer)
  clearSleepTimer(session)
  session.closed = true
  stopDetector(session)
  clearPoll(session)
  session.telemetryToken += 1
  killProcs(session)
  for (const [event, listener] of session.listeners) session.coordinator.off(event, listener)
  session.listeners = []
  session.phase = 'closed'
  session.endReason = session.endReason || String(reason || 'ended')
  refreshTvStatus(session)
  setTimeout(() => releasePipes(session), tv.pipeReleaseDelayMs).unref?.()
}

function bindCallEvents(session) {
  const { coordinator, callId } = session
  const on = (event, listener) => {
    coordinator.on(event, listener)
    session.listeners.push([event, listener])
  }

  on('call_state', info => {
    if (info?.callId !== callId || session.closed) return
    if (info.isRinging && session.phase === 'calling' && !session.link) {
      session.phase = 'ringing'
      refreshTvStatus(session)
    }
    if (info.isActive && !session.connected) {
      session.connected = true
      session.phase = 'playing'
      session.writerRetries = 0
      clearTimeout(session.waitTimer)
      if (!session.pipe?.writer) startWriter(session)
      startDetector(session)
      refreshTvStatus(session)
    }
  })
  on('call_ended', info => {
    if (info?.callId === callId) finishTvSession(session, info?.stateData?.endReason)
  })
  on('call_error', err => {
    if (session.closed || (err?.callId && err.callId !== callId)) return
    sendNote(session, `〘 ⚠ 〙 *TV Engine Notice*\n\n> ◈ ${err?.message || err}`)
  })
  on('call_reconnecting', (info, detail) => {
    if (info?.callId !== callId || session.closed) return
    if (session.phase !== 'reconnecting') session.resumePhase = session.phase
    session.phase = 'reconnecting'
    session.reconnect = detail
    refreshTvStatus(session)
  })
  on('call_reconnected', info => {
    if (info?.callId !== callId || session.closed || session.phase !== 'reconnecting') return
    session.phase = session.resumePhase || 'playing'
    session.resumePhase = null
    session.reconnect = null
    refreshTvStatus(session)
  })
}

async function startTvSession(m, { conn }, channel, { note = '', history = [], fxMode = 'normal' } = {}) {
  const voip = await voipOf(conn)
  try {
    await voip.listen()
  } catch (err) {
    throw `Failed to connect to the VoIP service: ${err?.message || err}`
  }
  const coordinator = voip.coordinator
  if (!coordinator) throw 'The VoIP coordinator is not ready yet.'

  const quality = channelQuality(channel)
  const useRoom = typeof voip.createRoom === 'function'
  let room = null
  let callId
  try {
    if (useRoom) {
      room = await voip.createRoom('silence', videoConfigOf(quality), {
        isVideo: true,
        autoEndCall: false,
        autoDowngrade: false,
        safetyMs: tv.joinWaitMs * 2
      })
      callId = room.callId
    } else {
      callId = await coordinator.startCall({
        peerJid: m.sender,
        isVideo: true,
        videoConfig: videoConfigOf(quality)
      })
    }
  } catch (err) {
    throw `Failed to ${useRoom ? 'create the VoIP TV room' : 'place the video call'}: ${err?.message || err}`
  }

  const session = {
    conn,
    chat: m.chat,
    requester: m.sender,
    coordinator,
    callId,
    link: room?.link || '',
    channel,
    quality,
    fxMode,
    history: [...history],
    startedAt: Date.now(),
    pipe: null,
    loadedSource: null,
    retired: [],
    phase: 'calling',
    connected: false,
    closed: false,
    writerRetries: 0,
    editChain: Promise.resolve(),
    statusKey: null,
    reconnect: null,
    resumePhase: null,
    endReason: '',
    listeners: [],
    waitTimer: null,
    sleepTimer: null,
    sleepUntil: 0,
    switching: false,
    poll: null,
    ring: [],
    tried: new Set([channel.url]),
    autoNote: note,
    detector: null,
    telemetry: null,
    telemetryToken: 0,
    procs: new Set()
  }

  room?.on?.('error', err => {
    if (!session.closed) sendNote(session, `〘 ⚠ 〙 *TV Room Alert*\n\n> ◈ ${err?.message || err}`)
  })
  bindCallEvents(session)
  tv.sessions.set(m.chat, session)

  session.waitTimer = setTimeout(() => {
    if (session.closed || session.connected) return
    coordinator.endCall(callId).catch(() => {})
    sendNote(
      session,
      '〘 ⏳ 〙 *TV Session Timed Out*\n\n> ◈ No viewers joined the room within the waiting window.\n\n▷ _Send .tv anytime to start a new broadcast_'
    )
    finishTvSession(session, 'no viewers')
  }, tv.joinWaitMs)
  session.waitTimer.unref?.()

  try {
    session.pipe = await openPipe()
    spawnWriter(session, session.pipe, channel)

    // The bundled VoIP audio engine only accepts a local, finite audio file.
    // Passing an HLS URL here makes it call fs.access(url), which produces:
    // "File not found: https://.../playlist.m3u8". The call session already
    // starts its silence capture automatically, while the live video is fed
    // through the FIFO below by FFmpeg. Do not send remote HLS URLs to
    // coordinator.loadAudio().
    if (!/^https?:\/\//i.test(String(channel.url || ''))) {
      await withTimeout(coordinator.loadAudio(callId, channel.url), tv.loadTimeoutMs, 'loadAudio')
    }
    await withTimeout(coordinator.loadVideo(callId, session.pipe.source, { embeddedAudio: true }), tv.loadTimeoutMs, 'loadVideo')
    session.loadedSource = session.pipe.source
    if (session.connected && !session.pipe.writer) startWriter(session)
  } catch (err) {
    coordinator.endCall(callId).catch(() => {})
    finishTvSession(session, 'failed')
    if (isUnsupportedVoipVideoError(err)) {
      await sendVideoEngineFallback(conn, m.chat, channel, m.raw)
      return
    }
    throw `Failed to initialize live stream pipeline: ${err?.message || err}`
  }

  if (session.closed) throw 'The TV room closed before playback could start.'
  try {
    const sent = await conn.sendMessage(
      m.chat,
      { text: tvStatusText(session) },
      m.raw?.key ? { quoted: m.raw } : {}
    )
    session.statusKey = sent?.key || null
  } catch (err) {
    coordinator.endCall(callId).catch(() => {})
    finishTvSession(session, 'failed')
    throw `Failed to send the broadcast monitor card: ${err?.message || err}`
  }

  buildRing(session)
  collectTelemetry(session)
  refreshTvStatus(session)
}

async function switchVideo(session) {
  if (session.loadedSource !== session.pipe.source) {
    try {
      await withTimeout(
        session.coordinator.swapVideoSource(session.callId, session.pipe.source, { embeddedAudio: true }),
        tv.loadTimeoutMs,
        'swapVideoSource'
      )
    } catch (err) {
      sendNote(session, `〘 ⚠ 〙 *Video Swap Error*\n\n> ◈ ${err?.message || err}`)
      return
    }
    session.loadedSource = session.pipe.source
  }
  releaseRetired(session)
}

// ============================================================================
// FAILOVER RING & HOT-SWAP RETUNING
// ============================================================================

function catalogOf() {
  return global.waTvPlaylist?.channels || []
}

function buildRing(session) {
  session.ring = tvSource.rankFailover(catalogOf(), session.channel, {
    limit: tv.failoverSize,
    exclude: session.tried,
    qualityOf: channelQuality
  })
}

async function isReachable(session, channel) {
  if (await tvSource.probeStream(channel).catch(() => false)) return true
  return ffmpegProbe(channel, tv.failoverProbeMs, session)
}

async function withSwitchLock(session, task) {
  if (session.closed) throw 'The TV session has already ended.'
  if (session.switching) throw 'A channel switch is already in progress. Please wait a moment.'
  session.switching = true
  try {
    return await task()
  } finally {
    session.switching = false
  }
}

async function retune(session, channel, { auto = false, pushHistory = true } = {}) {
  const live = session.connected
  const previous = session.pipe
  if (!live) killWriter(previous)
  const next = live ? await openPipe() : previous
  spawnWriter(session, next, channel)
  try {
    // Remote HLS feeds are decoded by the FFmpeg video writer. The bundled
    // VoIP audio loader only accepts local finite files, so keep its automatic
    // silence capture for remote TV channels instead of calling fs.access(URL).
    if (!/^https?:\/\//i.test(String(channel.url || ''))) {
      await withTimeout(session.coordinator.loadAudio(session.callId, channel.url), tv.loadTimeoutMs, 'loadAudio')
    }
  } catch (err) {
    if (live) closePipe(next)
    else killWriter(next)
    throw `Failed to switch audio feed: ${err?.message || err}`
  }
  if (session.closed) {
    if (live) closePipe(next)
    throw 'The TV session ended during the channel switch.'
  }

  stopDetector(session)
  killProcs(session)
  if (live) {
    killWriter(previous)
    if (previous) session.retired.push(previous)
    session.pipe = next
  }

  if (pushHistory && session.channel && session.channel.url !== channel.url) {
    session.history.push(session.channel)
    if (session.history.length > 15) session.history.shift()
  }

  session.channel = channel
  session.writerRetries = 0
  session.telemetry = null
  session.telemetryToken += 1
  if (!auto) {
    session.tried = new Set([channel.url])
    session.autoNote = ''
  } else {
    session.tried.add(channel.url)
  }
  if (live) await switchVideo(session)
  if (session.closed) return releasePipes(session)
  buildRing(session)
  startDetector(session)
  collectTelemetry(session)
  refreshTvStatus(session)
}

async function tuneSession(session, channel, opts = {}) {
  if (!session.connected) throw 'Wait until at least one viewer joins the VoIP TV room before switching.'
  if (session.channel.url === channel.url && !opts.forceReload) throw `${channel.name} is already playing.`
  return withSwitchLock(session, () => retune(session, channel, opts))
}

async function restartTvSession(m, extra, session, channel, opts = {}) {
  if (!session.connected) throw 'Wait until at least one viewer joins the VoIP TV room before switching.'
  return withSwitchLock(session, async () => {
    const nextHistory = [...session.history]
    if (session.channel && session.channel.url !== channel.url) {
      nextHistory.push(session.channel)
      if (nextHistory.length > 15) nextHistory.shift()
    }
    session.endReason = 'switched'
    await session.coordinator.endCall(session.callId).catch(() => {})
    finishTvSession(session, 'switched')
    return startTvSession(m, extra, channel, {
      ...opts,
      history: nextHistory,
      fxMode: session.fxMode
    })
  })
}

async function stopTvSession(session, reason) {
  if (session.closed) return
  session.endReason = reason
  await session.coordinator.endCall(session.callId).catch(() => {})
  finishTvSession(session, reason)
}

async function failoverSession(session, reason, { stopWhenExhausted = false } = {}) {
  if (session.closed) return 'closed'
  if (session.switching) return 'busy'
  session.switching = true
  let attempts = 0
  let rebuild = null
  try {
    if (!session.ring.length) buildRing(session)
    while (session.ring.length && !session.closed) {
      const candidate = session.ring.shift()
      session.tried.add(candidate.url)
      attempts += 1
      if (!(await isReachable(session, candidate))) continue
      if (session.closed) return 'closed'
      const note = `Auto-Failover (${reason})`
      if (channelQuality(candidate) !== session.quality && session.connected) {
        rebuild = { candidate, note }
        break
      }
      try {
        await retune(session, candidate, { auto: true })
      } catch (err) {
        logger.warn(`[tv] failover to ${candidate.name} failed: ${err?.message || err}`)
        continue
      }
      session.autoNote = note
      refreshTvStatus(session)
      sendNote(
        session,
        `〘 ◈ 〙 *Automatic Stream Failover*\n\n> ✦ *Reason:* ${reason}\n> ◈ *Switched To:* ${candidate.name}`
      )
      return 'switched'
    }
  } finally {
    session.switching = false
  }

  if (rebuild && !session.closed) {
    try {
      const m = { chat: session.chat, sender: session.requester, raw: null }
      sendNote(
        session,
        `〘 ◈ 〙 *Automatic Resolution Switch*\n\n> ✦ *Reason:* ${reason}\n> ◈ *New Channel:* ${rebuild.candidate.name}\n\n▷ _Generating updated room link..._`
      )
      await restartTvSession(m, { conn: session.conn }, session, rebuild.candidate, { note: rebuild.note })
      return 'switched'
    } catch (err) {
      sendNote(session, `〘 ✕ 〙 *Failover Error*\n\n> ◈ ${err?.message || err}`)
      return 'none'
    }
  }

  if (session.closed) return 'closed'
  if (stopWhenExhausted) {
    if (attempts > 0) {
      sendNote(
        session,
        '〘 ✕ 〙 *Broadcast Terminated*\n\n> ◈ The primary stream and all backup channels in the failover ring are unreachable.\n\n▷ _Send .tv to choose another channel_'
      )
      await stopTvSession(session, 'all channels failed')
    } else {
      sendNote(
        session,
        '〘 ⚠ 〙 *Stream Interrupted*\n\n> ◈ The live feed stopped unexpectedly.\n\n▷ _Send .tv to pick another channel_'
      )
    }
  }
  return 'none'
}

async function switchSession(session, channel, { probe = true, pushHistory = true, forceReload = false } = {}) {
  if (!session.connected) throw 'Wait until at least one viewer joins the VoIP TV room before switching.'
  if (session.channel.url === channel.url && !forceReload) throw `${channel.name} is already playing.`
  if (probe && !(await isReachable(session, channel))) {
    throw `${channel.name} is not reachable right now. It may be offline or geo-restricted; try another channel.`
  }
  if (session.quality !== channelQuality(channel)) {
    const m = { chat: session.chat, sender: session.requester, raw: null }
    return restartTvSession(m, { conn: session.conn }, session, channel)
  }
  return tuneSession(session, channel, { pushHistory, forceReload })
}

// ============================================================================
// CREATIVE TOOLS: SNAPSHOT, DVR CLIP, REMOTE, SURFING, FX MODES & SLEEP
// ============================================================================

async function captureSnapshotBuffer(session, timeoutMs = 15_000) {
  const channel = session.channel
  return new Promise((resolve, reject) => {
    const chunks = []
    let totalBytes = 0
    let done = false
    const finish = (err, buf) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        proc.kill('SIGKILL')
      } catch {}
      if (err) reject(err)
      else resolve(buf)
    }

    const vfArgs = VIDEO_FX_PRESETS[session.fxMode]?.vf ? ['-vf', VIDEO_FX_PRESETS[session.fxMode].vf] : []
    const proc = spawn(
      FFMPEG,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        ...inputArgsOf(channel),
        '-rw_timeout',
        '12000000',
        ...liveStartArgs(channel.url),
        '-i',
        channel.url,
        '-an',
        '-sn',
        ...vfArgs,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-'
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    )
    proc.unref?.()
    track(session, proc)
    const timer = setTimeout(() => finish(new Error('Frame capture timed out')), timeoutMs)
    timer.unref?.()

    proc.stdout.on('data', chunk => {
      totalBytes += chunk.length
      if (totalBytes <= 8 * 1024 * 1024) chunks.push(chunk)
    })
    proc.on('error', err => finish(err))
    proc.on('close', code => {
      const buf = Buffer.concat(chunks)
      if (code === 0 && buf.length > 256) finish(null, buf)
      else finish(new Error('Could not decode a clean video frame from this stream'))
    })
  })
}

async function handleSnapshot(m, { conn }) {
  const session = tv.sessions.get(m.chat)
  if (!session || session.closed) throw 'No active TV broadcast in this chat. Start one with .tv first.'

  await m.react('📸').catch(() => {})
  const buffer = await captureSnapshotBuffer(session)
  const t = session.telemetry
  const resLabel = t?.video?.width ? `${t.video.width}x${t.video.height}` : session.quality

  const caption = [
    '⌘ *𝗟𝗜𝗩𝗘 𝗦𝗧𝗥𝗘𝗔𝗠 𝗦𝗡𝗔𝗣𝗦𝗛𝗢𝗧* ⌘',
    '',
    `> ✦ *Channel:* ${session.channel.name}`,
    `> ◈ *Region:* ${countryLabel(session.channel.country)}`,
    `> ◈ *Resolution:* ${resLabel}`,
    `> ◈ *FX Preset:* ${VIDEO_FX_PRESETS[session.fxMode || 'normal']?.label || 'Normal'}`,
    `> ◈ *Uptime:* ${formatDuration(Date.now() - session.startedAt)}`,
    '',
    '▷ _Captured live from the active broadcast feed_'
  ].join('\n')

  await conn.sendMessage(m.chat, { image: buffer, caption }, m.raw?.key ? { quoted: m.raw } : {})
}

async function handleClipRecord(m, { conn }, rawSec) {
  const session = tv.sessions.get(m.chat)
  if (!session || session.closed) throw 'No active TV broadcast in this chat. Start one with .tv first.'

  const duration = Math.min(25, Math.max(5, parseInt(rawSec, 10) || 10))
  const tmpFile = path.join(os.tmpdir(), `tv-clip-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp4`)

  await m.react('🎬').catch(() => {})
  await m.reply(
    [
      '〘 ⏳ 〙 *Recording Live DVR Clip*',
      '',
      `> ✦ *Channel:* ${session.channel.name}`,
      `> ◈ *Duration:* ${duration} seconds`,
      '',
      '▷ _Capturing real-time video & audio stream..._'
    ].join('\n')
  )

  try {
    const vfArgs = VIDEO_FX_PRESETS[session.fxMode]?.vf ? ['-vf', VIDEO_FX_PRESETS[session.fxMode].vf] : []
    await new Promise((resolve, reject) => {
      let done = false
      const finish = err => {
        if (done) return
        done = true
        clearTimeout(timer)
        try {
          proc.kill('SIGKILL')
        } catch {}
        if (err) reject(err)
        else resolve()
      }

      const proc = spawn(
        FFMPEG,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
          ...inputArgsOf(session.channel),
          '-rw_timeout',
          '15000000',
          ...liveStartArgs(session.channel.url),
          '-i',
          session.channel.url,
          '-t',
          String(duration),
          ...vfArgs,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '26',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          tmpFile
        ],
        { stdio: 'ignore', windowsHide: true }
      )
      proc.unref?.()
      track(session, proc)
      const timer = setTimeout(() => finish(new Error('DVR clip recording timed out')), (duration + 20) * 1000)
      timer.unref?.()
      proc.on('error', err => finish(err))
      proc.on('close', code => {
        if (code === 0 && fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 1024) finish(null)
        else finish(new Error('Failed to mux live DVR clip from this stream'))
      })
    })

    const videoBuffer = fs.readFileSync(tmpFile)
    const caption = [
      '⌘ *𝗟𝗜𝗩𝗘 𝗗𝗩𝗥 𝗖𝗟𝗜𝗣* ⌘',
      '',
      `> ✦ *Channel:* ${session.channel.name}`,
      `> ◈ *Region:* ${countryLabel(session.channel.country)}`,
      `> ◈ *Clip Length:* ${duration}s (${(videoBuffer.length / (1024 * 1024)).toFixed(2)} MB)`,
      '',
      '▷ _Recorded directly from Saziki Live TV_'
    ].join('\n')

    await conn.sendMessage(
      m.chat,
      { video: videoBuffer, mimetype: 'video/mp4', caption },
      m.raw?.key ? { quoted: m.raw } : {}
    )
    await m.react('✅').catch(() => {})
  } finally {
    fs.rm(tmpFile, { force: true }, () => {})
  }
}

async function sendRemoteControl(m, { conn, usedPrefix }) {
  const session = tv.sessions.get(m.chat)
  if (!session || session.closed) {
    throw `No active TV broadcast in this chat. Send *${usedPrefix}tv* to launch one.`
  }

  if (!session.ring.length) buildRing(session)

  const rawSections = [
    {
      title: 'Channel Zapper',
      rows: [
        {
          header: 'Next Channel in Region',
          title: '⏭️ Surf Next Channel',
          description: `Switch to next ${countryName(session.channel.country)} stream`,
          id: `${usedPrefix}tv next`
        },
        {
          header: 'Previous Channel in Region',
          title: '⏮️ Surf Previous',
          description: `Switch to previous ${countryName(session.channel.country)} stream`,
          id: `${usedPrefix}tv prev`
        },
        ...(session.history.length
          ? [
              {
                header: 'Previous Watched Stream',
                title: `🔙 ${session.history[session.history.length - 1].name}`,
                description: 'Return to the last watched channel',
                id: `${usedPrefix}tv back`
              }
            ]
          : []),
        {
          header: 'Random Live Stream',
          title: '🎲 Lucky Channel Surf',
          description: 'Jump to a random verified live channel',
          id: `${usedPrefix}tv random`
        }
      ]
    },
    {
      title: 'Live Capture & Tools',
      rows: [
        {
          header: 'Instant Frame Capture',
          title: '📸 Take Live Snapshot',
          description: 'Grab an HD frame from the current stream',
          id: `${usedPrefix}tv snap`
        },
        {
          header: 'Live DVR Recording',
          title: '🎬 Record 10s Clip',
          description: 'Record and send a 10-second MP4 clip',
          id: `${usedPrefix}tv clip 10`
        },
        {
          header: 'Save to Chat Favorites',
          title: '⭐ Bookmark Channel',
          description: `Save ${session.channel.name} to quick dial`,
          id: `${usedPrefix}tv fav add`
        },
        {
          header: 'Automatic Backup Ring',
          title: '🔁 Backup Failover',
          description: 'Switch immediately to the next healthy backup',
          id: `${usedPrefix}tv failover`
        }
      ]
    },
    {
      title: 'Video FX Presets',
      rows: Object.entries(VIDEO_FX_PRESETS).map(([key, preset]) => ({
        header: session.fxMode === key ? 'Currently Active Preset' : 'Video Filter Preset',
        title: `${session.fxMode === key ? '✦ ' : ''}${preset.label}`,
        description: `Apply ${preset.label} mode (${usedPrefix}tv mode ${key})`,
        id: `${usedPrefix}tv mode ${key}`
      }))
    }
  ]

  if (session.ring.length) {
    rawSections.push({
      title: 'Backup Channels',
      rows: session.ring.slice(0, 5).map(ch => ({
        header: `${countryLabel(ch.country)} Backup`,
        title: String(ch.name || ''),
        description: `Switch to backup in ${channelQuality(ch)}`,
        id: `${usedPrefix}tv ${ch.name}`
      }))
    })
  }

  rawSections.push({
    title: 'Power & Sleep Timer',
    rows: [
      {
        header: 'Auto-Shutdown Timer',
        title: '⏲️ Sleep Timer (30m)',
        description: 'Automatically close the TV room in 30 minutes',
        id: `${usedPrefix}tv sleep 30`
      },
      {
        header: 'Terminate Broadcast',
        title: '⏹️ Stop TV Broadcast',
        description: 'End the VoIP call and release stream pipes',
        id: `${usedPrefix}tv stop`
      }
    ]
  })

  const sections = rawSections.map(sec => ({
    title: String(sec.title || 'Controls').slice(0, tv.titleLength),
    rows: sec.rows.map(r => ({
      ...r,
      title: String(r.title || '').slice(0, tv.titleLength)
    }))
  }))

  await conn.sendButton(
    m.chat,
    {
      text: tvStatusText(session),
      footer: `${usedPrefix}tv snap · ${usedPrefix}tv clip 10 · ${usedPrefix}tv next · ${usedPrefix}tv stop`,
      nativeFlow: [{ text: '🎛️ Live Remote Control', sections }]
    },
    m.raw
  )
}

async function surfAdjacentChannel(m, { isOwner }, direction = 1) {
  const session = tv.sessions.get(m.chat)
  if (!session || session.closed) throw 'No active TV broadcast in this chat. Start one with .tv first.'
  if (session.requester !== m.sender && !isOwner) {
    throw 'Only the user who started the TV broadcast can surf channels.'
  }
  if (!session.connected) {
    throw 'Wait until at least one viewer joins the VoIP TV room before surfing channels.'
  }

  await m.react('📺').catch(() => {})
  const { channels } = await loadCatalog()
  const code = countryCode(session.channel)
  const pool = exactCountryEntries(channels, code).map(e => e.channel)
  const list = pool.length > 1 ? pool : channels
  if (!list.length) throw 'No channels available to surf.'

  let idx = list.findIndex(ch => ch.url === session.channel.url)
  if (idx < 0) idx = 0

  const maxChecks = Math.min(8, list.length - 1)
  for (let step = 1; step <= maxChecks; step++) {
    const targetIdx = (idx + direction * step + list.length) % list.length
    const candidate = list[targetIdx]
    if (!candidate || candidate.url === session.channel.url) continue
    if (await isReachable(session, candidate)) {
      clearPoll(session)
      return switchSession(session, candidate, { probe: false })
    }
  }
  throw `Could not find another reachable channel in ${countryName(code)} right now.`
}

async function surfPreviousHistory(m, { isOwner }) {
  const session = tv.sessions.get(m.chat)
  if (!session || session.closed) throw 'No active TV broadcast in this chat.'
  if (session.requester !== m.sender && !isOwner) {
    throw 'Only the user who started the TV broadcast can switch channels.'
  }
  if (!session.connected) {
    throw 'Wait until at least one viewer joins the VoIP TV room before switching channels.'
  }
  if (!session.history.length) throw 'No previous channel in your viewing history yet.'

  const previousChannel = session.history.pop()
  await m.react('🔙').catch(() => {})
  clearPoll(session)
  return switchSession(session, previousChannel, { probe: true, pushHistory: false })
}

async function playRandomChannel(m, { conn, isOwner }, regionFilter = '') {
  const { channels } = await loadCatalog()
  let pool = channels
  if (regionFilter) {
    const entries = listEntries(channels, regionFilter)
    if (!entries.length) throw `No channels found matching region "${regionFilter}".`
    pool = entries.map(e => e.channel)
  }

  const cleanPool = pool.filter(ch => !/\[(not 24\/7|geo-blocked)\]|\(DVR\)/i.test(ch.name))
  const candidates = [...(cleanPool.length ? cleanPool : pool)].sort(() => Math.random() - 0.5).slice(0, 10)

  await m.react('🎲').catch(() => {})
  for (const candidate of candidates) {
    if (await tvSource.probeStream(candidate).catch(() => false)) {
      return playChannel(m, { conn, isOwner }, candidate)
    }
  }
  throw 'Could not lock onto a responsive random stream right now. Try again in a moment.'
}

async function changeFxMode(m, { isOwner, usedPrefix }, modeArg) {
  const session = tv.sessions.get(m.chat)
  if (!session || session.closed) throw `No active TV broadcast in this chat. Start one with *${usedPrefix}tv* first.`
  if (session.requester !== m.sender && !isOwner) {
    throw 'Only the user who started the TV broadcast can change the video FX preset.'
  }

  const key = String(modeArg || '').trim().toLowerCase()
  if (!key || !VIDEO_FX_PRESETS[key]) {
    const available = Object.entries(VIDEO_FX_PRESETS)
      .map(([k, v]) => `> ◈ *${usedPrefix}tv mode ${k}* — ${v.label}`)
      .join('\n')
    return m.reply(
      [
        '⌘ *𝗕𝗥𝗢𝗔𝗗𝗖𝗔𝗦𝗧 𝗩𝗜𝗗𝗘𝗢 𝗙𝗫* ⌘',
        '',
        `> ✦ *Current Mode:* ${VIDEO_FX_PRESETS[session.fxMode || 'normal']?.label}`,
        '',
        '✦ *𝗔𝗩𝗔𝗜𝗟𝗔𝗕𝗟𝗘 𝗣𝗥𝗘𝗦𝗘𝗧𝗦*',
        available,
        '',
        '▷ _Select a preset to hot-swap the video processing pipeline_'
      ].join('\n')
    )
  }

  if (!session.connected) {
    throw 'Wait until at least one viewer joins the VoIP TV room before changing video FX.'
  }
  if (session.fxMode === key) throw `${VIDEO_FX_PRESETS[key].label} is already active.`
  session.fxMode = key
  await m.react('🎨').catch(() => {})
  await switchSession(session, session.channel, { probe: false, pushHistory: false, forceReload: true })
  return m.reply(
    `〘 ✓ 〙 *Video FX Updated*\n\n> ✦ *Active Preset:* ${VIDEO_FX_PRESETS[key].label}\n> ◈ *Channel:* ${session.channel.name}`
  )
}

async function handleSleepCommand(m, { isOwner, usedPrefix }, arg) {
  const session = tv.sessions.get(m.chat)
  if (!session || session.closed) throw `No active TV broadcast in this chat. Start one with *${usedPrefix}tv* first.`
  if (session.requester !== m.sender && !isOwner) {
    throw 'Only the user who started the TV broadcast can manage the sleep timer.'
  }

  const cleanArg = String(arg || '').trim().toLowerCase()
  if (!cleanArg) {
    if (!session.sleepUntil) {
      return m.reply(`〘 ◈ 〙 *Sleep Timer*\n\n> ◈ No sleep timer is set.\n\n▷ _Usage: ${usedPrefix}tv sleep <minutes|off>_`)
    }
    const left = Math.max(1, Math.ceil((session.sleepUntil - Date.now()) / 60_000))
    return m.reply(`〘 ⏳ 〙 *Sleep Timer Active*\n\n> ✦ *Remaining:* ${left} minute(s)`)
  }

  if (['off', 'cancel', '0', 'stop'].includes(cleanArg)) {
    clearSleepTimer(session)
    refreshTvStatus(session)
    return m.reply('〘 ✓ 〙 *Sleep Timer Cancelled*\n\n> ◈ Automatic broadcast shutdown has been disabled.')
  }

  const minutes = Math.min(240, Math.max(1, parseInt(cleanArg, 10) || 0))
  if (!minutes) throw `Usage: *${usedPrefix}tv sleep <minutes|off>*`

  clearSleepTimer(session)
  session.sleepUntil = Date.now() + minutes * 60_000
  session.sleepTimer = setTimeout(() => {
    if (session.closed) return
    sendNote(
      session,
      `〘 ⏳ 〙 *Sleep Timer Reached*\n\n> ◈ Automatically closing *${session.channel.name}* after ${minutes} minute(s).`
    )
    stopTvSession(session, 'sleep timer').catch(() => {})
  }, minutes * 60_000)
  session.sleepTimer.unref?.()
  refreshTvStatus(session)

  return m.reply(
    `〘 ✓ 〙 *Sleep Timer Armed*\n\n> ✦ *Shutdown In:* ${minutes} minute(s)\n> ◈ *Channel:* ${session.channel.name}`
  )
}

async function handleFavoritesCommand(m, { conn, usedPrefix }, subArgs) {
  const [action, ...rest] = subArgs
  const act = String(action || '').toLowerCase()
  const targetQuery = rest.join(' ').trim()

  if (act === 'add' || act === 'save') {
    let channel = null
    if (!targetQuery) {
      const session = tv.sessions.get(m.chat)
      if (!session || session.closed) {
        throw `Specify a channel name or start a broadcast first.\nUsage: *${usedPrefix}tv fav add <channel>*`
      }
      channel = session.channel
    } else {
      channel = await withSource(source => source.resolveChannel(targetQuery))
    }
    addChatFavorite(m.chat, channel)
    return m.reply(
      `〘 ✓ 〙 *Channel Bookmarked*\n\n> ✦ *Saved:* ${channel.name}\n> ◈ *Region:* ${countryLabel(channel.country)}\n\n▷ _Pinned to the top of your ${usedPrefix}tv home menu_`
    )
  }

  if (['del', 'rm', 'remove', 'delete'].includes(act)) {
    if (!targetQuery) throw `Usage: *${usedPrefix}tv fav del <name or number>*`
    const removed = removeChatFavorite(m.chat, targetQuery)
    if (!removed) throw `No saved favorite matched "${targetQuery}".`
    return m.reply(`〘 ✓ 〙 *Favorite Removed*\n\n> ◈ Removed ${removed} channel(s) from saved favorites.`)
  }

  const favs = getChatFavorites(m.chat)
  if (!favs.length) {
    return m.reply(
      [
        '⌘ *𝗦𝗔𝗩𝗘𝗗 𝗧𝗩 𝗙𝗔𝗩𝗢𝗥𝗜𝗧𝗘𝗦* ⌘',
        '',
        '> ◈ No favorite channels saved for this chat yet.',
        '',
        `> ✦ *Add Current Stream:* *${usedPrefix}tv fav add*`,
        `> ✦ *Add By Name:* *${usedPrefix}tv fav add <channel>*`,
        '',
        '▷ _Saved favorites appear at the top of the .tv interactive guide_'
      ].join('\n')
    )
  }

  const rows = favs.map((fav, idx) => ({
    header: `Favorite #${idx + 1} · ${countryLabel(fav.country)}`,
    title: String(fav.name || '').slice(0, tv.titleLength),
    description: `Launch stream (${usedPrefix}tv ${fav.name})`,
    id: `${usedPrefix}tv ${fav.name}`
  }))

  return sendSelect(conn, m, {
    heading: '⌘ *𝗦𝗔𝗩𝗘𝗗 𝗧𝗩 𝗙𝗔𝗩𝗢𝗥𝗜𝗧𝗘𝗦* ⌘',
    detail: [
      `> ✦ *Bookmarked Streams:* ${favs.length} / 12`,
      `> ◈ *Remove Entry:* *${usedPrefix}tv fav del <number>*`,
      '',
      '▷ _Select a bookmarked channel below to start streaming_'
    ].join('\n'),
    footer: `${usedPrefix}tv fav add <channel> · ${usedPrefix}tv fav del <number>`,
    buttonText: '⭐ Open Favorites',
    sectionTitle: 'Favorite Channels',
    rows
  })
}

// ============================================================================
// LIVE GROUP CHANNEL VOTING
// ============================================================================

async function neededVotes(conn, chat) {
  let humans = Infinity
  try {
    const meta = await conn.getGroupMetadata?.(chat)
    const count = meta?.participants?.length
    if (count) humans = Math.max(1, count - 1)
  } catch {}
  return Math.max(1, Math.min(tv.voteMinVotes, humans))
}

const YES_REGEX = /^(yes|y|ok|vote|\+1|confirm|agree)$/i

async function resolveVoteTarget(session, query, canUseUrl) {
  const channels = await withSource(source => source.loadChannels())
  const q = String(query).trim()
  if (/^https?:\/\//i.test(q)) {
    if (!canUseUrl) throw 'Only catalog channels can be nominated by group vote.'
    return withSource(source => source.resolveChannel(q))
  }
  if (/^\d+$/.test(q)) {
    const byIndex = tvSource.channelAt(Number(q))
    if (!byIndex) throw `No channel found at index ${q}.`
    return byIndex
  }
  if (isCountryQuery(channels, q.toLowerCase())) {
    const code = countryCode(exactCountryEntries(channels, q.toLowerCase())[0].channel)
    const candidates = tvSource.topOfCountry(channels, code, 5).filter(c => c.url !== session.channel.url)
    for (const candidate of candidates) {
      if (await isReachable(session, candidate)) return candidate
    }
    throw `No responsive channel found for ${countryName(code)} right now.`
  }
  return withSource(source => source.resolveChannel(q))
}

async function finishPoll(session, poll, passed) {
  if (session.poll !== poll) return
  clearPoll(session)
  refreshTvStatus(session)
  if (!passed) {
    return sendNote(
      session,
      `〘 ⏳ 〙 *Channel Vote Expired*\n\n> ✦ *Target:* ${poll.channel.name}\n> ◈ *Final Tally:* ${poll.votes.size}/${poll.needed} votes`
    )
  }
  sendNote(
    session,
    `〘 ✓ 〙 *Channel Vote Passed*\n\n> ✦ *Switching To:* ${poll.channel.name}\n> ◈ *Votes:* ${poll.votes.size}/${poll.needed}`
  )
  try {
    await switchSession(session, poll.channel)
  } catch (err) {
    sendNote(session, `〘 ✕ 〙 *Vote Switch Failed*\n\n> ◈ ${err?.message || err}`)
  }
}

async function voteCommand(m, { conn, text, usedPrefix, isOwner }) {
  const session = tv.sessions.get(m.chat)
  if (!session) throw `No TV broadcast is running in this chat. Start one with *${usedPrefix}tv* first.`
  const arg = String(text || '').trim()
  const privileged = isOwner || session.requester === m.sender
  const poll = session.poll

  if (!arg || YES_REGEX.test(arg)) {
    if (!poll) throw `No channel vote is currently active. Start one with *${usedPrefix}tv vote <channel | country | index>*`
    if (poll.votes.has(m.sender)) throw 'Your vote has already been recorded for this poll.'
    poll.votes.add(m.sender)
    if (poll.votes.size >= poll.needed) return finishPoll(session, poll, true)
    refreshTvStatus(session)
    const bar = buildBar(poll.votes.size, poll.needed, 8)
    return m.reply(
      `〘 ✓ 〙 *Vote Registered*\n\n> ✦ *Candidate:* ${poll.channel.name}\n> ◈ *Progress:* ${bar} (${poll.votes.size}/${poll.needed})`
    )
  }

  const isGroup = String(m.chat).endsWith('@g.us')
  if (!privileged && !isGroup) throw 'Only the user who started the TV broadcast can switch channels.'
  if (poll && !privileged) {
    throw `A vote is already in progress for *${poll.channel.name}* (${poll.votes.size}/${poll.needed}). Send *${usedPrefix}tv vote yes* to support it.`
  }

  const channel = await resolveVoteTarget(session, arg, privileged)
  if (channel.url === session.channel.url) throw `${channel.name} is already playing.`
  if (!session.connected) throw 'Wait until at least one viewer joins the TV room before switching.'

  if (privileged) {
    clearPoll(session)
    await m.react('📺').catch(() => {})
    return switchSession(session, channel)
  }

  const needed = await neededVotes(conn, m.chat)
  const fresh = {
    channel,
    needed,
    votes: new Set([m.sender]),
    timer: null
  }
  session.poll = fresh
  fresh.timer = setTimeout(() => finishPoll(session, fresh, false).catch(() => {}), tv.voteWindowMs)
  fresh.timer.unref?.()
  if (fresh.votes.size >= needed) return finishPoll(session, fresh, true)
  refreshTvStatus(session)

  const bar = buildBar(fresh.votes.size, needed, 8)
  return conn.sendMessage(
    m.chat,
    {
      text: [
        '⌘ *𝗟𝗜𝗩𝗘 𝗖𝗛𝗔𝗡𝗡𝗘𝗟 𝗩𝗢𝗧𝗘* ⌘',
        '',
        `> ✦ *Proposed Channel:* ${channel.name}`,
        `> ◈ *Region:* ${countryLabel(channel.country)}`,
        `> ◈ *Votes:* ${bar} (${fresh.votes.size}/${needed})`,
        `> ◈ *Window:* ${Math.round(tv.voteWindowMs / 1000)}s remaining`,
        '',
        `▷ _Send ${usedPrefix}tv vote yes to approve this switch_`
      ].join('\n')
    },
    m.raw?.key ? { quoted: m.raw } : {}
  )
}

// ============================================================================
// STREAM PROBING, PLAYBACK & DIAGNOSTICS
// ============================================================================

function ffmpegProbe(target, timeoutMs = 20_000, owner = null) {
  const url = typeof target === 'string' ? target : target.url
  return new Promise(resolve => {
    let done = false
    const finish = ok => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        proc.kill('SIGKILL')
      } catch {}
      resolve(ok)
    }
    const proc = spawn(
      FFMPEG,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-user_agent',
        target?.userAgent || tv.userAgent,
        ...(target?.referrer ? ['-referer', target.referrer] : []),
        '-rw_timeout',
        '15000000',
        '-i',
        url,
        '-t',
        '2',
        '-map',
        '0:v:0',
        '-c',
        'copy',
        '-f',
        'null',
        '-'
      ],
      { stdio: 'ignore', windowsHide: true }
    )
    proc.unref?.()
    track(owner, proc)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    proc.on('close', code => finish(code === 0))
    proc.on('error', () => finish(false))
  })
}

async function playChannel(m, { conn, isOwner }, channel) {
  const session = tv.sessions.get(m.chat)
  if (session && session.requester !== m.sender && !isOwner) {
    throw 'Only the user who started the TV broadcast can change the channel.'
  }

  await m.react('📺')
  let reachable = await withSource(source => source.probeStream(channel))
  if (!reachable) reachable = await ffmpegProbe(channel)
  if (!reachable) {
    throw `${channel.name} is not reachable right now. Many public streams are intermittently offline or geo-restricted; try another channel.`
  }

  if (!session) return startTvSession(m, { conn }, channel)
  clearPoll(session)
  if (session.quality !== channelQuality(channel)) return restartTvSession(m, { conn }, session, channel)
  return tuneSession(session, channel)
}

async function tvSelfTest(m) {
  const lines = ['⌘ *𝗧𝗩 𝗘𝗡𝗚𝗜𝗡𝗘 𝗗𝗜𝗔𝗚𝗡𝗢𝗦𝗧𝗜𝗖𝗦* ⌘', '']
  try {
    const channels = await tvSource.loadChannels()
    lines.push(`> ✦ *Catalog Status:* ONLINE (${channels.length.toLocaleString()} channels)`)
  } catch (err) {
    lines.push(`> ✕ *Catalog Status:* FAILED (${err?.message || err})`)
  }
  const sample = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8'
  const httpOk = await tvSource.probeStream(sample)
  const ffmpegOk = await ffmpegProbe(sample)
  const relayOk = await new Promise(resolve => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(true)))
  })

  lines.push(`> ◈ *HTTP Stream Probe:* ${httpOk ? 'PASS ✓' : 'FAIL ✕'}`)
  lines.push(`> ◈ *FFmpeg Demux Probe:* ${ffmpegOk ? 'PASS ✓' : 'FAIL ✕'}`)
  lines.push(`> ◈ *Local Relay (tcp):* ${relayOk ? 'PASS ✓' : 'FAIL ✕'}`)
  lines.push(`> ◈ *FFmpeg Binary:* ${FFMPEG}`)
  lines.push('> ◈ *VoIP Video Engine:* bundled (lib/packages/voip, needs ffmpeg)')
  lines.push(`> ◈ *Active Sessions:* ${tv.sessions.size} room(s)`)
  lines.push('', '▷ _Picture and sound travel through a local relay into the call_')
  return m.reply(lines.join('\n'))
}

// ============================================================================
// MAIN COMMAND ROUTER
// ============================================================================

async function tvPlay(m, extra) {
  const { conn, text, usedPrefix, isOwner } = extra
  const query = String(text || '').trim()
  if (!query) {
    skipQuota(m, extra)
    return sendHomeList(m, { conn, usedPrefix })
  }

  const [first, ...rest] = query.split(/\s+/)
  const sub = first.toLowerCase()

  if (sub === 'list') {
    skipQuota(m, extra)
    const parts = [...rest]
    let page = 1
    if (parts.length > 1 && /^\d{1,3}$/.test(parts[parts.length - 1])) page = Number(parts.pop())
    const filter = parts.join(' ').trim().toLowerCase()
    if (!filter) return sendCountryList(m, { conn, usedPrefix })
    const { channels, version } = await loadCatalog()
    return sendChannelSelect(
      m,
      { conn, usedPrefix },
      listEntries(channels, filter),
      version,
      `Filter: ${filter.toUpperCase()}`,
      { page, filter }
    )
  }

  if (sub === 'countries') {
    skipQuota(m, extra)
    const page = rest[0] && /^\d{1,3}$/.test(rest[0]) ? Number(rest[0]) : 1
    return sendCountryList(m, { conn, usedPrefix }, page)
  }

  if (sub === 'search') {
    skipQuota(m, extra)
    const wanted = rest.join(' ').trim()
    if (!wanted) throw `Usage: *${usedPrefix}tv search <channel name>*\nOr browse by country code: *${usedPrefix}tv ma*`
    const { channels, version } = await loadCatalog()
    const found = await withSource(source => source.searchChannels(channels, wanted, tv.pageSize))
    const entries = found.map(({ channel, index }) => ({
      channel,
      index,
      country: countryName(channel.country)
    }))
    if (!entries.length) throw `No channels matched "${wanted}".`
    return sendChannelSelect(m, { conn, usedPrefix }, entries, version, `Search: "${wanted}"`)
  }

  if (sub === 'test') {
    skipQuota(m, extra)
    return tvSelfTest(m)
  }

  if (sub === 'vote') {
    skipQuota(m, extra)
    return voteCommand(m, { ...extra, text: rest.join(' ') })
  }

  if (['remote', 'panel', 'control', 'controls'].includes(sub)) {
    skipQuota(m, extra)
    return sendRemoteControl(m, { conn, usedPrefix })
  }

  if (['snap', 'shot', 'screenshot', 'frame'].includes(sub)) {
    return handleSnapshot(m, { conn })
  }

  if (['clip', 'rec', 'record', 'dvr'].includes(sub)) {
    return handleClipRecord(m, { conn }, rest[0])
  }

  if (['next', 'skip'].includes(sub)) {
    return surfAdjacentChannel(m, { conn, isOwner }, 1)
  }

  if (['prev', 'previous'].includes(sub)) {
    return surfAdjacentChannel(m, { conn, isOwner }, -1)
  }

  if (['back', 'return', 'last'].includes(sub)) {
    return surfPreviousHistory(m, { isOwner })
  }

  if (['random', 'surf', 'lucky'].includes(sub)) {
    return playRandomChannel(m, { conn, isOwner }, rest.join(' ').trim())
  }

  if (['mode', 'fx', 'filter'].includes(sub)) {
    skipQuota(m, extra)
    return changeFxMode(m, { isOwner, usedPrefix }, rest[0])
  }

  if (['sleep', 'timer'].includes(sub)) {
    skipQuota(m, extra)
    return handleSleepCommand(m, { isOwner, usedPrefix }, rest[0])
  }

  if (['fav', 'favs', 'favorite', 'favorites', 'bookmark'].includes(sub)) {
    skipQuota(m, extra)
    return handleFavoritesCommand(m, { conn, usedPrefix }, rest)
  }

  if (sub === 'failover') {
    const session = tv.sessions.get(m.chat)
    if (!session || session.closed) throw 'No active TV broadcast in this chat.'
    if (session.requester !== m.sender && !isOwner) {
      throw 'Only the user who started the TV broadcast can trigger a manual failover.'
    }
    await m.react('🔁').catch(() => {})
    const res = await failoverSession(session, 'manual request')
    if (res !== 'switched') throw 'No reachable backup channel is currently available in the failover ring.'
    return
  }

  if (sub === 'stop') {
    skipQuota(m, extra)
    const session = tv.sessions.get(m.chat)
    if (!session) throw 'No TV broadcast is currently running in this chat.'
    if (session.requester !== m.sender && !isOwner) {
      throw 'Only the user who started the TV broadcast can stop it.'
    }
    await stopTvSession(session, 'stopped by user')
    return m.reply('〘 ✓ 〙 *Broadcast Stopped*\n\n> ◈ The VoIP TV room and media pipes have been closed.')
  }

  if (['info', 'status', 'now'].includes(sub)) {
    skipQuota(m, extra)
    const session = tv.sessions.get(m.chat)
    if (!session) throw `No TV broadcast is running in this chat. Start one with *${usedPrefix}tv*`
    return m.reply(tvStatusText(session))
  }

  const lower = query.toLowerCase()
  const { channels, version } = await loadCatalog()
  if (isCountryQuery(channels, lower)) {
    skipQuota(m, extra)
    const entries = exactCountryEntries(channels, lower)
    const code = countryCode(entries[0].channel)
    return sendChannelSelect(
      m,
      { conn, usedPrefix },
      entries,
      version,
      `${countryFlag(code)} ${entries[0]?.country || lower.toUpperCase()}`,
      { filter: code }
    )
  }

  const channel = await withSource(source => source.resolveChannel(query))
  return playChannel(m, { conn, isOwner }, channel)
}

async function tvPick(m, extra) {
  const { conn, text, isOwner } = extra
  const [version, index] = String(text || '').trim().split(/\s+/)
  const channel = await withSource(source => source.pickChannel(version, index))
  return playChannel(m, { conn, isOwner }, channel)
}

const clean = (text, command) =>
  String(text || '').replace(new RegExp('^\\s*' + command + '\\s+', 'i'), '').trim()

let handler = async (m, extra) => {
  const { command } = extra
  const isOwner = Boolean(extra.isOwner ?? m.senderIsOwner)
  try {
    if (/^tvpick$/i.test(command)) {
      const match = /(\d+)\s+(\d+)\s*$/.exec(String(extra.text || ''))
      if (!match) throw 'This channel list has expired. Send .tv to open a fresh list.'
      return await tvPick(m, { ...extra, isOwner, text: `${match[1]} ${match[2]}` })
    }
    return await tvPlay(m, { ...extra, isOwner, text: clean(extra.text, 'tv(?:pick)?') })
  } catch (err) {
    skipQuota(m, extra)
    logger.warn(`[tv] ${err?.message || err}`)
    await m
      .reply(`〘 ⚠ 〙 *Live TV Notice*\n\n> ◈ ${err?.message || err}`)
      .catch(() => {})
  }
}

handler.help = ['tv [country|channel]']
handler.tags = ['internet']
handler.command = ['tv', 'tvpick']
handler.limit = 1

export default handler
