
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import logger from '../lib/print.js'
import { downloadQueue, enqueue } from '../lib/queue.js'
import { runWithLadder } from '../lib/ytladder.js'

// ───────────── settings ─────────────
const MAX_RESULTS = 10
const MAX_DURATION_SEC = 60 * 60          // refuse videos longer than 1 hour
const MAX_FILE_MB = 300                    // refuse files bigger than this
const SEND_AS_VIDEO_MB = 90                // above this, MP4 is sent as a document
const AUDIO_QUALITIES = [128, 192, 320]    // kbps
const VIDEO_HEIGHTS = [144, 240, 360, 480, 720, 1080]
const BIN_MAX_AGE_DAYS = 7                 // re-download yt-dlp when older than this
const SEARCH_TIMEOUT = 45_000
const INFO_TIMEOUT = 60_000
const DOWNLOAD_TIMEOUT = 15 * 60_000

const ROOT = process.cwd()
const BIN_DIR = path.join(ROOT, 'bin')
const TMP_DIR = path.join(ROOT, 'tmp')
const COOKIES = path.join(ROOT, 'database', 'youtube-cookies.txt') // optional (Netscape format) if YouTube asks for a login

const busy = new Set()

// ───────────── tools: yt-dlp + ffmpeg ─────────────
const run = (file, args, { timeout = 60_000 } = {}) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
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

let ytdlpPath = null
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
    if (process.env.YTDLP_PATH && (await canRun(process.env.YTDLP_PATH))) return process.env.YTDLP_PATH

    const local = path.join(BIN_DIR, 'yt-dlp')
    if (fs.existsSync(local)) {
      const ageDays = (Date.now() - fs.statSync(local).mtimeMs) / 86_400_000
      if (ageDays > BIN_MAX_AGE_DAYS) {
        try {
          await downloadYtdlp(local)
          logger.info('[song] yt-dlp updated')
        } catch (err) {
          logger.warn(`[song] yt-dlp update failed: ${err.message}`)
        }
      }
      if (await canRun(local)) return local
    }

    if (await canRun('yt-dlp')) return 'yt-dlp'

    logger.info('[song] downloading yt-dlp ...')
    await downloadYtdlp(local)
    if (!(await canRun(local))) throw new Error('yt-dlp was downloaded but cannot run on this server')
    return local
  })().catch((err) => {
    ytdlpPromise = null
    throw err
  })
  return ytdlpPromise
}

let ffmpegPath = undefined
const getFfmpeg = async () => {
  if (ffmpegPath !== undefined) return ffmpegPath
  const candidates = [process.env.FFMPEG_PATH, '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'].filter(Boolean)
  for (const c of candidates) {
    if (await canRun(c, ['-version'])) return (ffmpegPath = c)
  }
  try {
    const mod = await import('ffmpeg-static')
    const p = mod.default || mod
    if (p && (await canRun(p, ['-version']))) return (ffmpegPath = p)
  } catch {}
  return (ffmpegPath = null)
}

// YouTube now needs a JavaScript runtime for signature solving; Node is already here.
// If the yt-dlp build is too old to know the option, retry without it.
const ytRunOnce = async (ytdlp, args, opts) => {
  try {
    return await run(ytdlp, ['--js-runtimes', `node:${process.execPath}`, ...args], opts)
  } catch (err) {
    if (/no such option|unrecognized arguments/i.test(String(err?.stderr || err?.message))) {
      return await run(ytdlp, args, opts)
    }
    throw err
  }
}
// YouTube blocks datacenter IPs: retry with other clients / no cookies / looser format.
const ytRun = (ytdlp, args, opts) => runWithLadder((a) => ytRunOnce(ytdlp, a, opts), args, { looseFormat: args.includes('-x') ? 'ba/b/ba*' : 'bv*+ba/b/ba*' })

const baseArgs = () => {
  const args = ['--no-warnings', '--no-playlist', '--no-cache-dir', '--socket-timeout', '20', '--retries', '3']
  if (fs.existsSync(COOKIES)) args.push('--cookies', COOKIES)
  return args
}

const cleanError = (err) => {
  const text = String(err?.stderr || err?.message || err)
  const line = text.split('\n').reverse().find((l) => /ERROR/i.test(l)) || text.split('\n').pop() || text
  const msg = line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/i, '').trim()
  if (/sign in|confirm you.?re not a bot|cookies/i.test(text)) {
    return 'YouTube asked for verification from this server. Put a cookies.txt file in the bot folder and try again.'
  }
  if (/Private video|unavailable|removed/i.test(text)) return 'This video is unavailable.'
  if (/File is larger than max-filesize/i.test(text)) return `The file is bigger than ${MAX_FILE_MB} MB.`
  return msg.slice(0, 220) || 'Unknown error'
}

// ───────────── helpers ─────────────
const YT_ID = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|music\.youtube\.com\/watch\?(?:.*&)?v=)([A-Za-z0-9_-]{11})/i
const VIDEO_URL = (id) => `https://www.youtube.com/watch?v=${id}`

const clip = (value, max) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}
const fmtDuration = (sec) => {
  sec = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}
const fmtViews = (n) => {
  n = Number(n) || 0
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}
const fmtSize = (bytes) => {
  const mb = bytes / 1048576
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

const search = async (query) => {
  const ytdlp = await getYtdlp()
  const { stdout } = await ytRun(
    ytdlp,
    [...baseArgs(), '--flat-playlist', '--dump-single-json', `ytsearch${MAX_RESULTS}:${query}`],
    { timeout: SEARCH_TIMEOUT }
  )
  const data = JSON.parse(stdout)
  return (data.entries || [])
    .filter((e) => e?.id && String(e.id).length === 11)
    .map((e) => ({
      id: e.id,
      title: e.title || 'Untitled',
      channel: e.channel || e.uploader || '',
      duration: e.duration || 0,
      views: e.view_count || 0
    }))
}

const getInfo = async (id) => {
  const ytdlp = await getYtdlp()
  const { stdout } = await ytRun(ytdlp, [...baseArgs(), '--ignore-no-formats-error', '--dump-single-json', VIDEO_URL(id)], { timeout: INFO_TIMEOUT })
  const info = JSON.parse(stdout)
  const heights = [
    ...new Set(
      (info.formats || [])
        .filter((f) => f.vcodec && f.vcodec !== 'none' && f.height)
        .map((f) => f.height)
    )
  ].sort((a, b) => a - b)
  return {
    id,
    title: info.title || 'Untitled',
    channel: info.channel || info.uploader || '',
    duration: info.duration || 0,
    views: info.view_count || 0,
    thumbnail: info.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    heights
  }
}

const pickVideoHeights = (available) => {
  const wanted = VIDEO_HEIGHTS.filter((h) => !available.length || available.some((a) => a >= h * 0.9))
  return wanted.length ? wanted : [360]
}

const findOutput = (base) => {
  const prefix = path.basename(base)
  const files = fs.readdirSync(TMP_DIR).filter((f) => f.startsWith(prefix) && !/\.(part|ytdl|temp)$/i.test(f))
  files.sort((a, b) => fs.statSync(path.join(TMP_DIR, b)).size - fs.statSync(path.join(TMP_DIR, a)).size)
  return files[0] ? path.join(TMP_DIR, files[0]) : null
}
const removeByPrefix = (base) => {
  try {
    const prefix = path.basename(base)
    for (const f of fs.readdirSync(TMP_DIR)) if (f.startsWith(prefix)) fs.unlinkSync(path.join(TMP_DIR, f))
  } catch {}
}

const download = async (id, kind, quality) => {
  fs.mkdirSync(TMP_DIR, { recursive: true })
  const ytdlp = await getYtdlp()
  const ffmpeg = await getFfmpeg()
  const base = path.join(TMP_DIR, `song_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`)
  const args = [
    ...baseArgs(),
    '--max-filesize', `${MAX_FILE_MB}M`,
    '-o', `${base}.%(ext)s`
  ]
  if (ffmpeg) args.push('--ffmpeg-location', ffmpeg)

  if (kind === 'mp3') {
    if (!ffmpeg) {
      // no ffmpeg: send the original audio stream (m4a) instead of converting
      args.push('-f', 'bestaudio[ext=m4a]/bestaudio/best')
    } else {
      args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', `${quality}K`)
    }
  } else {
    const h = Number(quality)
    if (ffmpeg) {
      args.push(
        '-f', `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best/b`,
        '--merge-output-format', 'mp4'
      )
    } else {
      args.push('-f', `best[height<=${h}][ext=mp4]/best[height<=${h}]/best`)
    }
  }
  args.push(VIDEO_URL(id))

  try {
    await ytRun(ytdlp, args, { timeout: DOWNLOAD_TIMEOUT })
  } catch (err) {
    removeByPrefix(base)
    throw err
  }
  const file = findOutput(base)
  if (!file) throw new Error('The download finished but no file was produced.')
  return { file, base }
}

// ───────────── messages ─────────────
const edit = async (conn, m, key, text) => {
  try {
    if (key) return await conn.sendMessage(m.chat, { text, edit: key })
  } catch {}
  return m.reply(text).catch(() => {})
}

const sendResults = async (conn, m, query, results, usedPrefix, command) => {
  const rows = results.map((r, i) => ({
    header: clip(`${i + 1}. ${r.title}`, 60),
    title: clip(`${r.channel || 'YouTube'} · ${fmtDuration(r.duration)}`, 72),
    description: r.views ? `${fmtViews(r.views)} views` : undefined,
    id: `${usedPrefix}${command} yt:${r.id}`
  }))
  await conn.sendButton(
    m.chat,
    {
      text: `🎵 *Song Search*\nQuery: *${clip(query, 60)}*\nResults: *${results.length}*\n\nSelect a video:`,
      footer: 'YouTube',
      nativeFlow: [{ text: 'Select Video', sections: [{ title: 'Results', rows }] }]
    },
    m.raw
  )
}

const sendTypeChoice = async (conn, m, info, usedPrefix, command) => {
  const text =
    `🎬 *${clip(info.title, 90)}*\n` +
    `👤 ${clip(info.channel, 40) || 'YouTube'}\n` +
    `⏱ ${fmtDuration(info.duration)}${info.views ? `  ·  👁 ${fmtViews(info.views)}` : ''}\n\n` +
    'Choose the format:'
  const payload = {
    text,
    footer: 'Audio = MP3 · Video = MP4',
    nativeFlow: [
      { text: '🎵 Audio (MP3)', id: `${usedPrefix}${command} fmt:${info.id}:audio` },
      { text: '🎬 Video (MP4)', id: `${usedPrefix}${command} fmt:${info.id}:video` }
    ]
  }
  try {
    await conn.sendButton(m.chat, { ...payload, image: { url: info.thumbnail } }, m.raw)
  } catch (err) {
    logger.warn(`[song] thumbnail header failed: ${err.message}`)
    await conn.sendButton(m.chat, payload, m.raw)
  }
}

const sendQualities = async (conn, m, id, type, usedPrefix, command) => {
  let info = null
  let rows
  if (type === 'audio') {
    rows = AUDIO_QUALITIES.map((q) => ({
      title: `MP3 · ${q} kbps`,
      description: q === 128 ? 'Small size' : q === 192 ? 'Good quality' : 'Best quality',
      id: `${usedPrefix}${command} dl:${id}:mp3:${q}`
    }))
  } else {
    try {
      info = await getInfo(id)
    } catch {
      info = { heights: [] }
    }
    rows = pickVideoHeights(info.heights).map((h) => ({
      title: `MP4 · ${h}p`,
      description: h <= 240 ? 'Small size' : h <= 480 ? 'Balanced' : 'High quality',
      id: `${usedPrefix}${command} dl:${id}:mp4:${h}`
    }))
  }
  await conn.sendButton(
    m.chat,
    {
      text: type === 'audio' ? '🎵 *Choose the MP3 quality*' : '🎬 *Choose the MP4 quality*',
      footer: 'Higher quality = bigger file',
      nativeFlow: [{ text: 'Select Quality', sections: [{ title: type === 'audio' ? 'Audio' : 'Video', rows }] }]
    },
    m.raw
  )
}

const deliver = async (conn, m, id, kind, quality) => {
  const key = `${m.chat}:${m.sender}`
  if (busy.has(key)) return m.reply('⏳ A download is already running for you. Please wait.')
  busy.add(key)

  let status = null
  try {
    status = await m.reply(`⏳ Downloading ${kind === 'mp3' ? `MP3 ${quality}kbps` : `MP4 ${quality}p`} ...`)
  } catch {}
  const statusKey = status?.key || null

  let result = null
  const streams = []
  try {
    const meta = await getInfo(id).catch(() => null)
    if (meta && meta.duration > MAX_DURATION_SEC) {
      throw Object.assign(new Error('too long'), { friendly: `This video is longer than ${MAX_DURATION_SEC / 60} minutes.` })
    }

    result = await enqueue(downloadQueue, () => download(id, kind, quality), {
      onWait: (pos) => edit(conn, m, statusKey, `🕒 Server is busy — you are #${pos} in the queue ...`)
    })
    await edit(conn, m, statusKey, '⏳ Processing ...')
    const size = fs.statSync(result.file).size
    const ext = path.extname(result.file).slice(1).toLowerCase()
    const title = meta?.title || 'song'
    const safeName = title.replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 80) || 'song'

    await edit(conn, m, statusKey, `📤 Uploading ${fmtSize(size)} ...`)

    const quoted = m.raw?.key ? { quoted: m.raw } : {}
    const stream = () => {
      const s = fs.createReadStream(result.file)
      s.on('error', (e) => logger.warn(`[song] file stream error: ${e.message}`))
      streams.push(s)
      return s
    }

    if (kind === 'mp3') {
      const isMp3 = ext === 'mp3'
      await conn.sendMessage(
        m.chat,
        {
          audio: { stream: stream() },
          mimetype: isMp3 ? 'audio/mpeg' : 'audio/mp4',
          fileName: `${safeName}.${ext}`,
          ptt: false
        },
        quoted
      )
    } else if (size / 1048576 > SEND_AS_VIDEO_MB) {
      await conn.sendMessage(
        m.chat,
        {
          document: { stream: stream() },
          mimetype: 'video/mp4',
          fileName: `${safeName}.${ext}`,
          caption: `🎬 ${clip(title, 100)}\n${quality}p · ${fmtSize(size)}`
        },
        quoted
      )
    } else {
      await conn.sendMessage(
        m.chat,
        {
          video: { stream: stream() },
          mimetype: 'video/mp4',
          fileName: `${safeName}.${ext}`,
          caption: `🎬 ${clip(title, 100)}\n${quality}p · ${fmtSize(size)}`
        },
        quoted
      )
    }
    await edit(conn, m, statusKey, `✅ Done · ${fmtSize(size)}`)
  } catch (err) {
    logger.warn(`[song] ${err.message}`)
    await edit(conn, m, statusKey, `❌ ${err.friendly || cleanError(err)}`)
  } finally {
    busy.delete(key)
    for (const s of streams) s.destroy()
    if (result?.base) removeByPrefix(result.base)
  }
}

// ───────────── handler ─────────────
let handler = async (m, { conn, text, usedPrefix, command }) => {
  let input = String(text || '').trim()
  // When a list row / button is tapped, the core may hand us "song yt:ID" (command word included).
  // Keep only the action token so both forms work.
  const action = /(?:^|\s)((?:yt|fmt|dl):[A-Za-z0-9_:-]+)\s*$/.exec(input)
  if (action) input = action[1]
  if (!input) {
    return m.reply(
      `🎵 Type a song name or a YouTube link.\n\nExample:\n*${usedPrefix}${command} Shape of You*\n*${usedPrefix}${command} https://youtu.be/xxxxxxxxxxx*`
    )
  }

  // actions coming from the interactive lists / buttons
  let match
  if ((match = /^yt:([A-Za-z0-9_-]{11})$/.exec(input))) {
    await m.reply('🔎 Loading video info ...').catch(() => {})
    try {
      const info = await getInfo(match[1])
      return await sendTypeChoice(conn, m, info, usedPrefix, command)
    } catch (err) {
      return m.reply(`❌ ${cleanError(err)}`)
    }
  }
  if ((match = /^fmt:([A-Za-z0-9_-]{11}):(audio|video)$/.exec(input))) {
    try {
      return await sendQualities(conn, m, match[1], match[2], usedPrefix, command)
    } catch (err) {
      return m.reply(`❌ ${cleanError(err)}`)
    }
  }
  if ((match = /^dl:([A-Za-z0-9_-]{11}):(mp3|mp4):(\d{2,4})$/.exec(input))) {
    return deliver(conn, m, match[1], match[2], Number(match[3]))
  }

  // a YouTube link → skip the search
  if ((match = YT_ID.exec(input))) {
    try {
      const info = await getInfo(match[1])
      return await sendTypeChoice(conn, m, info, usedPrefix, command)
    } catch (err) {
      return m.reply(`❌ ${cleanError(err)}`)
    }
  }

  // plain search
  const key = `search:${m.sender}`
  if (busy.has(key)) return
  busy.add(key)
  try {
    await m.reply(`🔎 Searching for "${clip(input, 60)}" ...`).catch(() => {})
    const results = await search(input)
    if (!results.length) return m.reply(`No results for "${clip(input, 60)}".`)
    await sendResults(conn, m, input, results, usedPrefix, command)
  } catch (err) {
    logger.warn(`[song] search failed: ${err.message}`)
    await m.reply(`❌ Search failed: ${cleanError(err)}`).catch(() => {})
  } finally {
    busy.delete(key)
  }
}

handler.help = ['song <name/link>']
handler.tags = ['downloader']
handler.command = ['song']
handler.cooldown = 3000

export default handler
