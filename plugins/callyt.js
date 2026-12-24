import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import logger from '../lib/print.js'
import { downloadQueue, enqueue } from '../lib/queue.js'
import { runWithLadder } from '../lib/ytladder.js'
import {
  requireVoip,
  attachCallEvents,
  formatVoipError,
  hangupCalls,
  listCalls,
  coerceCallMedia,
  hasVideoMedia,
  VIDEO_RESOLUTIONS
} from '../lib/voip.js'

let config = {}
try {
  config = (await import('../config.js')).default || {}
} catch {}

const ROOT = process.cwd()
const BIN_DIR = path.join(ROOT, 'bin')
const DL_DIR = path.join(ROOT, 'tmp', 'callyt')
const RESOLUTIONS = new Set(VIDEO_RESOLUTIONS) // ['240p','360p','480p','720p','1080p']
const DEFAULT_RESOLUTION = '720p'
const MAX_DURATION_SEC = Number(process.env.CALLYT_MAX_DURATION || config.callytMaxDuration || 10 * 60)
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const BIN_MAX_AGE_DAYS = 7

const YT_ID_RE = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/))([A-Za-z0-9_-]{11})/i
const YT_HOST_RE = /(^|\.)youtu(\.be|be\.com)$/i

// ───────────── process helpers (same pattern as song.js / live.js) ─────────────
const run = (file, args, { timeout = 60_000 } = {}) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '')
        return reject(err)
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
  })

const canRun = async (file, args = ['--version']) => {
  try {
    await run(file, args, { timeout: 15_000 })
    return true
  } catch {
    return false
  }
}

let ytdlpPromise = null
const downloadYtdlp = async (target) => {
  const arch = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux'
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${arch}`
  fs.mkdirSync(BIN_DIR, { recursive: true })
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`Could not download yt-dlp (HTTP ${res.status})`)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length < 1_000_000) throw new Error('Downloaded yt-dlp file looks invalid')
  const part = `${target}.part`
  fs.writeFileSync(part, buffer)
  fs.chmodSync(part, 0o755)
  fs.renameSync(part, target)
}
const getYtdlp = () => {
  if (ytdlpPromise) return ytdlpPromise
  ytdlpPromise = (async () => {
    const local = path.join(BIN_DIR, 'yt-dlp')
    if (fs.existsSync(local)) {
      const ageDays = (Date.now() - fs.statSync(local).mtimeMs) / 86_400_000
      if (ageDays > BIN_MAX_AGE_DAYS) await downloadYtdlp(local).catch(() => {})
      if (await canRun(local)) return local
    }
    if (await canRun('yt-dlp')) return 'yt-dlp'
    await downloadYtdlp(local)
    if (!(await canRun(local))) throw new Error('yt-dlp was downloaded but cannot run on this server')
    return local
  })().catch((err) => {
    ytdlpPromise = null
    throw err
  })
  return ytdlpPromise
}

// Cookies exported from a real YouTube-logged-in browser are what let yt-dlp get past
// "Sign in to confirm you're not a bot" — song.js already relies on this same file.
const COOKIE_FILES = [path.join(ROOT, 'database', 'cookies.txt'), path.join(ROOT, 'cookies.txt')]
const cookiesFile = () => COOKIE_FILES.find((f) => fs.existsSync(f)) || null

const ytBaseArgs = () => {
  const args = ['--no-warnings', '--no-playlist', '--no-cache-dir', '--socket-timeout', '20', '--retries', '3']
  const cookies = cookiesFile()
  if (cookies) args.push('--cookies', cookies)
  return args
}
const ytRunOnce = async (ytdlp, args, opts) => {
  try {
    return await run(ytdlp, ['--js-runtimes', `node:${process.execPath}`, ...args], opts)
  } catch (err) {
    if (/no such option|unrecognized arguments/i.test(String(err?.stderr || err?.message))) return run(ytdlp, args, opts)
    throw err
  }
}
// If YouTube blocks the formats (datacenter IPs), retry with other clients / without cookies / looser format.
const ytRun = (ytdlp, args, opts) => runWithLadder((a) => ytRunOnce(ytdlp, a, opts), args, { looseFormat: 'b/bv*+ba/ba*' })

const RES_HEIGHT = { '240p': 240, '360p': 360, '480p': 480, '720p': 720, '1080p': 1080 }

// ───────────── resolving + downloading ─────────────
export const parseVideoInput = (text) => {
  const value = String(text || '').trim()
  if (!value) return null
  const idMatch = YT_ID_RE.exec(value)
  if (idMatch) return { kind: 'url', url: `https://www.youtube.com/watch?v=${idMatch[1]}` }
  try {
    const u = new URL(value)
    if (YT_HOST_RE.test(u.hostname)) return { kind: 'url', url: value }
    return null
  } catch {
    return { kind: 'search', query: value }
  }
}

const fetchInfo = async (input) => {
  const ytdlp = await getYtdlp()
  const target = input.kind === 'search' ? `ytsearch1:${input.query}` : input.url
  const { stdout } = await ytRun(ytdlp, [...ytBaseArgs(), '--dump-single-json', '--no-download', target], { timeout: 60_000 })
  return JSON.parse(stdout)
}

const downloadMedia = async (webpageUrl, mode, height) => {
  const ytdlp = await getYtdlp()
  fs.mkdirSync(DL_DIR, { recursive: true })
  const id = crypto.randomBytes(5).toString('hex')
  const outTemplate = path.join(DL_DIR, `${id}.%(ext)s`)
  const args =
    mode === 'mp3'
      ? [...ytBaseArgs(), '-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '-o', outTemplate, '--print', 'after_move:filepath', webpageUrl]
      : [
          ...ytBaseArgs(),
          '-f', `bv*[height<=${height}]+ba/b[height<=${height}]/b`,
          '--merge-output-format', 'mp4',
          '-o', outTemplate,
          '--print', 'after_move:filepath',
          webpageUrl
        ]
  const { stdout } = await ytRun(ytdlp, args, { timeout: DOWNLOAD_TIMEOUT_MS })
  const filePath = stdout.trim().split('\n').filter(Boolean).pop()
  if (!filePath || !fs.existsSync(filePath)) throw new Error('Download finished but the output file was not found.')
  return filePath
}

const cleanupLater = (filePath, delayMs = 20 * 60_000) => {
  setTimeout(() => fs.rm(filePath, { force: true }, () => {}), delayMs)
}

// ───────────── number/target parsing (same convention as the real .call plugin) ─────────────
const normalizeNumber = (input) => {
  if (!input) return null
  const raw = String(input).trim()
  if (raw.includes('@')) {
    const digits = raw.split('@')[0].replace(/\D/g, '')
    return digits || null
  }
  const digits = raw.replace(/\D/g, '')
  return digits || null
}

const resolveTarget = (m, token) => {
  if (m.mentionedJid?.[0]) return normalizeNumber(m.mentionedJid[0])
  if (token) return normalizeNumber(token)
  return normalizeNumber(m.sender)
}

const friendlyYtError = (err) => {
  const msg = String(err?.stderr || err?.message || err)
  if (/Requested format is not available|Only images are available/i.test(msg)) return 'YouTube refused to give this server a stream (all fallbacks failed).'
  if (/Private video|unavailable|removed/i.test(msg)) return 'This video is unavailable.'
  if (/Sign in to confirm|not a bot/i.test(msg)) return 'YouTube is asking this server to verify it is not a bot.'
  return msg.split('\n').pop().slice(0, 200) || 'Unknown error.'
}

// ───────────── handler ─────────────
let handler = async (m, { conn, command = 'callyt', usedPrefix = '.', args = [] }) => {
  const sub = (args[0] || '').toLowerCase()

  if (sub === 'hangup' || sub === 'end' || sub === 'voipend') {
    try {
      requireVoip()
      const target = args[1] ? normalizeNumber(args[1]) || args[1] : null
      const count = await hangupCalls(target)
      return m.reply(count ? `⏹ Ended ${count} call(s).` : target ? 'No matching active call.' : 'No active call.')
    } catch (err) {
      return m.reply(formatVoipError(err))
    }
  }
  if (sub === 'list' || sub === 'voiplist') {
    try {
      requireVoip()
      const calls = listCalls()
      if (!calls.length) return m.reply('No active calls.')
      return m.reply(['*Active calls*', '', ...calls.map((c, i) => `${i + 1}. ${c.target || '-'} (id: ${c.callId || '-'})`)].join('\n'))
    } catch (err) {
      return m.reply(formatVoipError(err))
    }
  }

  if (!args.length) {
    return m.reply(
      [
        '📞 *Call-stream a YouTube video/audio*',
        '',
        `${usedPrefix}${command} <youtube link/search> [number] [quality] [mp3] [loop]`,
        `${usedPrefix}${command} hangup [number]`,
        `${usedPrefix}${command} list`,
        '',
        'quality: 240p · 360p · 480p · 720p (default) · 1080p',
        '',
        `Example: ${usedPrefix}${command} faded alan walker 2126xxxxxxx 480p`
      ].join('\n')
    )
  }

  // Pull out recognized flags/tokens (number, quality, mp3/mp4, loop) from anywhere in the
  // args, same spirit as the real .call plugin's option parsing — whatever's left is the
  // YouTube link/search text.
  const rest = []
  let mode = 'mp4'
  let resolution = DEFAULT_RESOLUTION
  let loop = false
  let numberToken = null
  for (const raw of args) {
    const lower = raw.toLowerCase()
    if (RESOLUTIONS.has(lower)) {
      resolution = lower
      continue
    }
    if (lower === 'mp3' || lower === 'audio') {
      mode = 'mp3'
      continue
    }
    if (lower === 'mp4' || lower === 'video') {
      mode = 'mp4'
      continue
    }
    if (lower === 'loop') {
      loop = true
      continue
    }
    if (!numberToken && /^\+?\d{6,15}$/.test(raw)) {
      numberToken = raw
      continue
    }
    rest.push(raw)
  }
  const query = rest.join(' ').trim()
  const input = parseVideoInput(query)
  if (!input) return m.reply('Please send a YouTube link (or video name to search).')

  const target = resolveTarget(m, numberToken)
  if (!target) return m.reply('Could not figure out who to call — mention someone or pass a number.')

  let voip
  try {
    voip = requireVoip()
  } catch (err) {
    return m.reply(formatVoipError(err))
  }

  const status = await m.reply('📞 Resolving the video...').catch(() => null)
  const statusKey = status?.key || null
  const edit = async (text) => {
    if (!statusKey) return m.reply(text).catch(() => {})
    try {
      await conn.sendMessage(m.chat, { text, edit: statusKey })
    } catch {
      await m.reply(text).catch(() => {})
    }
  }

  let filePath = null
  try {
    const info = await fetchInfo(input)
    if (info.duration && info.duration > MAX_DURATION_SEC) {
      return edit(`❌ Too long (${Math.round(info.duration / 60)} min). Limit is ${Math.round(MAX_DURATION_SEC / 60)} min.`)
    }
    await edit(`📞 *${info.title || 'Video'}*\nDownloading (${mode}, ${mode === 'mp3' ? 'audio only' : resolution})...`)
    const pageUrl = info.webpage_url || (input.kind === 'url' ? input.url : query)
    filePath = await enqueue(downloadQueue, () => downloadMedia(pageUrl, mode, RES_HEIGHT[resolution] || 720), {
      onWait: (pos) => edit(`🕒 Server is busy — you are #${pos} in the queue ...`)
    })
    cleanupLater(filePath)

    await edit(`📞 *${info.title || 'Video'}*\n☘ Ringing ${target}...`)
    const media = coerceCallMedia(filePath, { forceVideo: mode === 'mp4' })
    const options = { loop, autoEndCall: !loop, autoDowngrade: false }
    const call = await voip.call(target, media, hasVideoMedia(media) ? resolution : undefined, options)
    attachCallEvents(call, { conn, chat: m.chat })
    await edit(
      `📞 *${info.title || 'Video'}*\n${hasVideoMedia(media) ? `video · ${resolution}` : 'audio'}${loop ? ' · looping' : ''}\nCalling ${target}.`
    )
  } catch (err) {
    logger.warn(`[callyt] ${err?.message || err}`)
    if (filePath) fs.rm(filePath, { force: true }, () => {})
    const looksLikeYtError = /yt-dlp|ffmpeg|format|download/i.test(String(err?.message || ''))
    await edit(`❌ ${looksLikeYtError ? friendlyYtError(err) : formatVoipError(err)}`)
  }
}

handler.help = ['callyt <youtube url/search> [number] [240p..1080p] [mp3] [loop]', 'callyt hangup [number]', 'callyt list']
handler.tags = ['media']
handler.command = ['callyt', 'ytcall']
handler.cooldown = 15_000

export default handler
