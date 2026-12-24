import { existsSync, mkdirSync, unlinkSync, readdirSync, statSync, writeFileSync } from 'fs'
import { spawn } from 'child_process'
import path from 'path'
import config from '../config.js'
import logger from './print.js'
import { ensureYtDlp, resolveTool, binDir } from './installer.js'
import { fetchText, fetchHtml, extractMeta, extractJsonLd, parseBalancedJson, USER_AGENT } from './html.js'
import { runWithLadder } from './ytladder.js'

// ───────────────────────── Constants & State ─────────────────────────
const CUSTOM_SITES = [
  'xnxx.com',
  'pornhub.com',
  'xhamster.com'
]

const MB = 1024 * 1024
const MAX_AUDIO = 200 * MB
const MAX_VIDEO = 500 * MB
const MAX_DOCUMENT = 500 * MB
const YT_ID = /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i

const BINS = {
  ytdlp: null,
  ffmpeg: null,
  checked: false
}

let ytdlpTool = undefined

// ───────────────────────── Paths & File Helpers ─────────────────────────
const ensureDir = (dir) => {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

export const tmpDir = () => ensureDir(config.tempFolder || path.join(process.cwd(), 'temp'))

const randomName = (ext = '') =>
  `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`

export const tmpFile = (ext = '') => path.join(tmpDir(), randomName(ext))

export const safeUnlink = (file) => {
  if (!file) return
  try {
    if (existsSync(file)) unlinkSync(file)
  } catch {
    // ignore
  }
}

export const cleanupOldDownloads = (maxAgeMs = 30 * 60 * 1000) => {
  const dir = tmpDir()
  const now = Date.now()
  let removed = 0
  try {
    for (const entry of readdirSync(dir)) {
      if (!/^dl_|^voip_|^scrape_/.test(entry)) continue
      const full = path.join(dir, entry)
      try {
        const stats = statSync(full)
        if (stats.isFile() && now - stats.mtimeMs > maxAgeMs) {
          unlinkSync(full)
          removed++
        }
      } catch {
        // skip
      }
    }
  } catch {
    // skip
  }
  return removed
}

const fileSize = (file) => {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

const assertSize = (file, max, label) => {
  const size = fileSize(file)
  if (!size) throw new Error(`${label} 𝗶𝘀 𝗲𝗺𝗽𝘁𝘆 𝗼𝗿 𝗳𝗮𝗶𝗹𝗲𝗱 𝘁𝗼 𝗱𝗼𝘄𝗻𝗹𝗼𝗮𝗱.`)
  if (size > max) {
    safeUnlink(file)
    throw new Error(`${label} 𝘁𝗼𝗼 𝗹𝗮𝗿𝗴𝗲 (${formatBytes(size)}, 𝗺𝗮𝘅 ${formatBytes(max)}).`)
  }
  return size
}

export const formatBytes = (bytes) => {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`
}

export const formatDuration = (seconds) => {
  const n = Number(seconds) || 0
  const m = Math.floor(n / 60)
  const s = Math.floor(n % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

const sanitizeName = (name, fallback = 'file') =>
  String(name || fallback)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || fallback

const guessExt = (url, fallback = '') => {
  try {
    const clean = new URL(url).pathname
    const ext = path.extname(clean).toLowerCase()
    if (ext && ext.length <= 6) return ext
  } catch {
    // ignore
  }
  return fallback
}

// ───────────────────────── URL & Platform Detection ─────────────────────────
export const extractUrl = (text = '') => {
  const match = String(text).match(/https?:\/\/[^\s<>"']+/i)
  if (!match) return null
  return match[0].replace(/[),.;!?]+$/, '')
}

export const youtubeId = (url) => {
  const match = String(url).match(YT_ID)
  return match ? match[1] : null
}

export const detectPlatform = (url) => {
  const raw = String(url || '').toLowerCase()
  if (YT_ID.test(raw) || raw.includes('youtube.com') || raw.includes('youtu.be')) return 'youtube'
  if (raw.includes('tiktok.com') || raw.includes('vt.tiktok.com')) return 'tiktok'
  if (raw.includes('instagram.com') || raw.includes('instagr.am')) return 'instagram'
  if (raw.includes('facebook.com') || raw.includes('fb.watch') || raw.includes('fb.com')) return 'facebook'
  if (raw.includes('twitter.com') || raw.includes('x.com')) return 'twitter'
  if (raw.includes('snapchat.com') || raw.includes('t.snapchat.com')) return 'snapchat'

  for (const site of CUSTOM_SITES) {
    if (site && site !== '*' && raw.includes(site)) return 'custom'
  }

  return 'generic'
}

const shortHost = (url) => {
  try {
    return new URL(url).host
  } catch {
    return String(url)
  }
}

const firstHttpUrl = (value) => {
  if (!value) return null
  if (typeof value === 'string' && /^https?:\/\//i.test(value)) return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstHttpUrl(item)
      if (found) return found
    }
  }
  if (typeof value === 'object') {
    return firstHttpUrl(value.url || value.src || value.href || value.playAddr || value.downloadAddr)
  }
  return null
}

// ───────────────────────── Process & Tool Management ─────────────────────────
const runCommand = (bin, args, options = {}) =>
  new Promise((resolve, reject) => {
    const timeout = options.timeout || 120000
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: options.cwd || process.cwd()
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${bin} timed out after ${Math.round(timeout / 1000)}s`))
    }, timeout)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.length > 2 * 1024 * 1024) stdout = stdout.slice(-1024 * 1024)
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-1024 * 1024)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr, code })
      else reject(new Error((stderr || stdout || `${bin} exited ${code}`).trim().slice(0, 500)))
    })
  })

const which = async (names) => {
  for (const name of names) {
    try {
      await runCommand(name, ['--version'], { timeout: 6000 })
      return name
    } catch {
      // try next
    }
  }
  return null
}

const pickYtDlpBin = async () => {
  if (ytdlpTool) return ytdlpTool

  const localBin = path.join(binDir(), process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')

  if (existsSync(localBin)) {
    try {
      await runCommand(localBin, ['--version'], { timeout: 8000 })
      ytdlpTool = { bin: localBin, prefix: [] }
      logger.info(`yt-dlp ready (local bin: ${localBin})`)
      return ytdlpTool
    } catch (err) {
      logger.warn(`Local yt-dlp failed to run: ${err.message}`)
    }
  }

  try {
    const installed = await ensureYtDlp({ force: true })
    if (installed) {
      const candidate = { bin: installed, prefix: [] }
      await runCommand(candidate.bin, ['--version'], { timeout: 8000 })
      ytdlpTool = candidate
      logger.info(`yt-dlp auto-installed (${installed})`)
      return candidate
    }
  } catch (err) {
    logger.warn(`yt-dlp auto-install failed: ${err.message}`)
  }

  const python = await resolveTool('python3', ['--version']).catch(() => null)
  if (python) {
    try {
      await runCommand(python, ['-m', 'yt_dlp', '--version'], { timeout: 8000 })
      ytdlpTool = { bin: python, prefix: ['-m', 'yt_dlp'] }
      return ytdlpTool
    } catch {
      // ignore
    }
  }

  return null
}

export const detectTools = async () => {
  if (BINS.checked && (BINS.ytdlp || BINS.ffmpeg)) return BINS
  const tool = await pickYtDlpBin()
  BINS.ytdlp = tool ? (tool.prefix.length ? `${tool.bin} ${tool.prefix.join(' ')}` : tool.bin) : null
  BINS.ffmpeg = await which(['ffmpeg'])
  BINS.checked = true
  return BINS
}

export const installTools = async () => {
  try {
    const installed = await ensureYtDlp()
    if (installed) {
      ytdlpTool = { bin: installed, prefix: [] }
      logger.success(`yt-dlp available at ${installed}`)
    } else {
      logger.warn('yt-dlp is not available. Media downloads will use scraping fallbacks.')
    }
    return installed
  } catch (err) {
    logger.warn(`Tool installation failed: ${err.message}`)
    return null
  }
}

// ───────────────────────── yt-dlp Runner & Arguments ─────────────────────────
const resolveCookieFile = (url = '') => {
  const platform = detectPlatform(url)
  const dbDir = path.join(process.cwd(), 'database')
  const candidates =
    platform === 'instagram'
      ? [
          path.join(dbDir, 'instagram-cookies.txt'),
          path.join(dbDir, 'cookies.txt')
        ]
      : platform === 'youtube'
        ? [
            path.join(dbDir, 'youtube-cookies.txt')
          ]
        : []

  for (const file of candidates) {
    if (existsSync(file)) {
      try {
        if (statSync(file).size > 0) return file
      } catch {
        // skip
      }
    }
  }
  return null
}

const ytDlpCommonArgs = (tool, url = '') => {
  const args = [
    ...tool.prefix,
    '--no-playlist',
    '--no-warnings',
    '--no-cache-dir',
    '--no-mtime',
    '--restrict-filenames',
    '--retries', '3',
    '--fragment-retries', '3',
    '--socket-timeout', '20',
    '--user-agent', USER_AGENT,
    '--paths', tmpDir(),
    '--concurrent-fragments', '4'
  ]

  const cookieFile = resolveCookieFile(url)
  if (cookieFile) {
    args.push('--cookies', cookieFile)
  }

  return args
}

const runYtDlpOnce = async (tool, args, options = {}) => {
  const withJsRuntime = ['--js-runtimes', `node:${process.execPath}`, ...args]
  try {
    return await runCommand(tool.bin, withJsRuntime, options)
  } catch (err) {
    if (/no such option|unrecognized arguments/i.test(String(err?.message || ''))) {
      return await runCommand(tool.bin, args, options)
    }
    throw err
  }
}

// YouTube blocks datacenter IPs: retry with other clients / no cookies / looser format.
const runYtDlp = async (tool, args, options = {}) => {
  const isYoutube = /(youtube\.com|youtu\.be)/i.test(String(args[args.length - 1] || ''))
  if (!isYoutube) return runYtDlpOnce(tool, args, options)
  return runWithLadder((a) => runYtDlpOnce(tool, a, options), args, { looseFormat: args.includes('-x') ? 'ba/b/ba*' : 'bv*+ba/b/ba*' })
}

const ytDlpJson = async (url) => {
  const tool = await pickYtDlpBin()
  if (!tool) return null
  const result = await runYtDlp(tool, [
    ...ytDlpCommonArgs(tool, url),
    '--skip-download',
    '--ignore-no-formats-error',
    '-J',
    '--',
    url
  ], { timeout: 60000 })
  try {
    return JSON.parse(result.stdout)
  } catch {
    return null
  }
}

const findOutput = (stamp) => {
  const found = readdirSync(tmpDir())
    .filter((name) => name.startsWith(stamp))
    .map((name) => path.join(tmpDir(), name))
    .filter((file) => {
      try {
        return statSync(file).isFile() && statSync(file).size > 0
      } catch {
        return false
      }
    })
    .sort((a, b) => statSync(b).size - statSync(a).size)
  return found[0] || null
}

const ytDlpDownload = async (url, { audio = false } = {}) => {
  const tool = await pickYtDlpBin()
  if (!tool) throw new Error('yt-dlp 𝗶𝘀 𝗻𝗼𝘁 𝗮𝘃𝗮𝗶𝗹𝗮𝗯𝗹𝗲')

  const stamp = randomName('')
  const template = path.join(tmpDir(), `${stamp}.%(ext)s`)
  const maxSize = Number(config.maxDownloadSize) > 0 ? Number(config.maxDownloadSize) : MAX_VIDEO
  const maxSizeStr = `${Math.max(50, Math.floor(maxSize / MB))}M`

  const args = [
    ...ytDlpCommonArgs(tool, url),
    '--max-filesize', audio ? '200M' : maxSizeStr,
    '-o', template
  ]

  if (audio) {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '5', '-f', 'ba/bestaudio/b/best')
  } else {
    args.push('-f', 'bv*+ba/b/best', '--merge-output-format', 'mp4')
  }

  args.push('--', url)

  await runYtDlp(tool, args, { timeout: 600000, cwd: tmpDir() })

  const found = findOutput(stamp)
  if (!found) throw new Error('yt-dlp 𝗳𝗶𝗻𝗶𝘀𝗵𝗲𝗱 𝗯𝘂𝘁 𝗳𝗶𝗹𝗲 𝗻𝗼𝘁 𝗳𝗼𝘂𝗻𝗱.')
  return found
}

// ───────────────────────── HTTP & Fallback Extractors ─────────────────────────
const downloadHttp = async (url, dest, maxBytes) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 45000)
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
        Referer: url
      }
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared && declared > maxBytes) throw new Error(`𝗙𝗶𝗹𝗲 𝘁𝗼𝗼 𝗹𝗮𝗿𝗴𝗲 (${formatBytes(declared)}).`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > maxBytes) throw new Error(`𝗙𝗶𝗹𝗲 𝘁𝗼𝗼 𝗹𝗮𝗿𝗴𝗲 (${formatBytes(buffer.length)}).`)
    if (!buffer.length) throw new Error('𝗘𝗺𝗽𝘁𝘆 𝗳𝗶𝗹𝗲.')
    writeFileSync(dest, buffer)
    return {
      file: dest,
      size: buffer.length,
      mime: response.headers.get('content-type') || '',
      fileName: sanitizeName(path.basename(new URL(response.url).pathname) || path.basename(dest))
    }
  } finally {
    clearTimeout(timer)
  }
}

const pipedInstances = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.ducks.party',
  'https://pipedapi.darkness.services',
  'https://api.piped.private.coffee',
  'https://pipedapi.reallyaweso.me',
  'https://api.piped.yt',
  'https://pipedapi.r4fo.com'
]

const invidiousInstances = [
  'https://yewtu.be',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://invidious.fdn.fr',
  'https://iv.ggtyler.dev',
  'https://invidious.privacyredirect.com',
  'https://vid.puffyan.us',
  'https://invidious.protokolla.fi',
  'https://invidious.materialio.us',
  'https://inv.tux.pizza'
]

const tryInstances = async (instances, fn, label) => {
  const errors = []
  for (const base of instances) {
    try {
      const result = await fn(base)
      if (result) {
        logger.info(`${label} ok via ${shortHost(base)}`)
        return result
      }
    } catch (err) {
      const message = err?.message || String(err)
      logger.warn(`${label} skip ${shortHost(base)}: ${message}`)
      errors.push(`${shortHost(base)}: ${message}`)
    }
  }
  throw new Error(`${label} 𝗳𝗮𝗶𝗹𝗲𝗱 𝗼𝗻 ${instances.length} 𝗶𝗻𝘀𝘁𝗮𝗻𝗰𝗲𝘀 (${errors.slice(-2).join('; ')})`)
}

const youtubeViaPiped = async (id) =>
  tryInstances(pipedInstances, async (base) => {
    const result = await fetchText(`${base}/streams/${id}`, {
      timeout: 12000,
      accept: 'application/json',
      requireOk: true
    })
    const data = JSON.parse(result.text)
    if (!data?.title && !data?.videoStreams) throw new Error('empty payload')
    const video = (data.videoStreams || [])
      .filter((item) => item.url)
      .sort((a, b) => (b.height || 0) - (a.height || 0))
      .find((item) => !item.videoOnly && (item.height || 720) <= 720)
      || (data.videoStreams || []).find((item) => item.url && !item.videoOnly)
      || (data.videoStreams || []).find((item) => item.url)
    const audio = (data.audioStreams || []).find((item) => item.url)
    if (!video?.url && !audio?.url) throw new Error('no streams')
    return {
      title: data.title,
      duration: data.duration,
      thumbnail: data.thumbnailUrl,
      videoUrl: video?.url || null,
      audioUrl: audio?.url || video?.url || null,
      source: `piped:${shortHost(base)}`
    }
  }, 'Piped')

const youtubeViaInvidious = async (id) =>
  tryInstances(invidiousInstances, async (base) => {
    const result = await fetchText(`${base}/api/v1/videos/${id}`, {
      timeout: 12000,
      accept: 'application/json',
      requireOk: true
    })
    const data = JSON.parse(result.text)
    if (data?.error) throw new Error(data.error)
    const formats = [...(data.formatStreams || []), ...(data.adaptiveFormats || [])]
    const video = formats.find((item) => item.url && String(item.type || item.mimeType || '').includes('video'))
    const audio = formats.find((item) => item.url && String(item.type || item.mimeType || '').includes('audio'))
    if (!video?.url && !audio?.url) throw new Error('no streams')
    return {
      title: data.title,
      duration: data.lengthSeconds,
      thumbnail: data.videoThumbnails?.[0]?.url,
      videoUrl: video?.url || null,
      audioUrl: audio?.url || video?.url || null,
      source: `invidious:${shortHost(base)}`
    }
  }, 'Invidious')

const youtubeViaWatchPage = async (id) => {
  const page = await fetchText(`https://www.youtube.com/watch?v=${id}&hl=en`, { timeout: 20000 })
  const marker = page.text.indexOf('ytInitialPlayerResponse')
  if (marker === -1) throw new Error('𝗣𝗹𝗮𝘆𝗲𝗿 𝗿𝗲𝘀𝗽𝗼𝗻𝘀𝗲 𝗻𝗼𝘁 𝗳𝗼𝘂𝗻𝗱.')
  const from = page.text.indexOf('{', marker)
  const data = parseBalancedJson(page.text, from)
  const details = data?.videoDetails || {}
  const formats = [
    ...(data?.streamingData?.formats || []),
    ...(data?.streamingData?.adaptiveFormats || [])
  ].filter((item) => item.url)
  const video = formats.find((item) => String(item.mimeType || '').includes('video/mp4'))
  const audio = formats.find((item) => String(item.mimeType || '').includes('audio'))
  if (!video && !audio) throw new Error('𝗬𝗼𝘂𝗧𝘂𝗯𝗲 𝘀𝘁𝗿𝗲𝗮𝗺 𝗲𝗻𝗰𝗿𝘆𝗽𝘁𝗲𝗱 / 𝗻𝗼𝘁 𝗮𝘃𝗮𝗶𝗹𝗮𝗯𝗹𝗲 𝘄𝗶𝘁𝗵𝗼𝘂𝘁 𝘆𝘁-𝗱𝗹𝗽.')
  return {
    title: details.title,
    duration: Number(details.lengthSeconds || 0),
    thumbnail: details.thumbnail?.thumbnails?.slice(-1)[0]?.url,
    videoUrl: video?.url || null,
    audioUrl: audio?.url || video?.url || null,
    source: 'watch-page'
  }
}

const youtubeInfoFallback = async (url) => {
  const id = youtubeId(url)
  if (!id) throw new Error('𝗜𝗻𝘃𝗮𝗹𝗶𝗱 𝗬𝗼𝘂𝗧𝘂𝗯𝗲 𝗨𝗥𝗟.')
  const attempts = [
    ['piped', () => youtubeViaPiped(id)],
    ['invidious', () => youtubeViaInvidious(id)],
    ['watch-page', () => youtubeViaWatchPage(id)]
  ]
  for (const [name, fn] of attempts) {
    try {
      return await fn()
    } catch (err) {
      logger.warn(`YouTube ${name} failed: ${err.message}`)
    }
  }
  throw new Error(`𝗙𝗮𝗶𝗹𝗲𝗱 𝘁𝗼 𝗲𝘅𝘁𝗿𝗮𝗰𝘁 𝗬𝗼𝘂𝗧𝘂𝗯𝗲 𝗮𝗳𝘁𝗲𝗿 ${attempts.length} 𝗺𝗲𝘁𝗵𝗼𝗱𝘀. 𝗧𝗿𝘆 𝗮𝗴𝗮𝗶𝗻 𝗹𝗮𝘁𝗲𝗿.`)
}

const tiktokFromPage = async (url) => {
  const page = await fetchHtml(url, { timeout: 20000 })
  const html = page.buffer.toString('utf8')
  const jsonLd = extractJsonLd(html)
  const videoLd = jsonLd.find((item) => item['@type'] === 'VideoObject') || jsonLd[0]
  const fromLd = firstHttpUrl(videoLd?.contentUrl || videoLd?.embedUrl)
  const fromMeta = page.meta.video
  const univ = html.indexOf('__UNIVERSAL_DATA_FOR_REHYDRATION__')
  let fromState = null
  let title = page.meta.title
  if (univ !== -1) {
    const jsonStart = html.indexOf('{', univ)
    const data = parseBalancedJson(html, jsonStart)
    const item = data?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct
    fromState = firstHttpUrl(item?.video?.playAddr || item?.video?.downloadAddr)
    title = item?.desc || title
  }
  const media = fromState || fromMeta || fromLd
  if (!media) throw new Error('𝗧𝗶𝗸𝗧𝗼𝗸 𝘀𝘁𝗿𝗲𝗮𝗺 𝗻𝗼𝘁 𝗳𝗼𝘂𝗻𝗱 𝗼𝗻 𝗽𝗮𝗴𝗲.')
  return { title, videoUrl: media, audioUrl: media, thumbnail: page.meta.image, source: 'tiktok-page' }
}

const tiktokFromTikwm = async (url) => {
  const result = await fetchText(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, {
    timeout: 20000,
    accept: 'application/json'
  })
  const data = JSON.parse(result.text)
  const item = data?.data
  const media = item?.play || item?.wmplay || item?.hdplay
  if (!media) throw new Error('tikwm 𝗱𝗶𝗱 𝗻𝗼𝘁 𝗿𝗲𝘁𝘂𝗿𝗻 𝗺𝗲𝗱𝗶𝗮.')
  return {
    title: item.title || 'TikTok',
    videoUrl: media,
    audioUrl: item.music || media,
    thumbnail: item.cover,
    source: 'tikwm'
  }
}

const instagramFromPage = async (url) => {
  const page = await fetchHtml(url, { timeout: 20000 })
  const video = page.meta.video
  const image = page.meta.image
  if (!video && !image) throw new Error('𝗜𝗻𝘀𝘁𝗮𝗴𝗿𝗮𝗺 𝗺𝗲𝗱𝗶𝗮 𝗻𝗼𝘁 𝗳𝗼𝘂𝗻𝗱 (𝗹𝗼𝗴𝗶𝗻/𝗽𝗿𝗶𝘃𝗮𝘁𝗲 𝗽𝗮𝗴𝗲).')
  return {
    title: page.meta.title || 'Instagram',
    videoUrl: video || null,
    imageUrl: video ? null : image,
    thumbnail: image,
    source: 'instagram-og'
  }
}

const facebookFromPage = async (url) => {
  const page = await fetchText(url, { timeout: 20000 })
  const html = page.text
  const hd = html.match(/hd_src(?:_no_ratelimit)?:"([^"]+)"/) || html.match(/"playable_url_quality_hd":"([^"]+)"/)
  const sd = html.match(/sd_src(?:_no_ratelimit)?:"([^"]+)"/) || html.match(/"playable_url":"([^"]+)"/)
  const raw = hd?.[1] || sd?.[1]
  if (!raw) {
    const meta = extractMeta(html, page.url)
    if (meta.video) return { title: meta.title || 'Facebook', videoUrl: meta.video, thumbnail: meta.image, source: 'facebook-og' }
    throw new Error('𝗙𝗮𝗰𝗲𝗯𝗼𝗼𝗸 𝘃𝗶𝗱𝗲𝗼 𝗻𝗼𝘁 𝗳𝗼𝘂𝗻𝗱 (𝗺𝗮𝘆𝗯𝗲 𝗽𝗿𝗶𝘃𝗮𝘁𝗲).')
  }
  const videoUrl = JSON.parse(`"${raw}"`)
  const meta = extractMeta(html, page.url)
  return { title: meta.title || 'Facebook', videoUrl, thumbnail: meta.image, source: 'facebook-page' }
}

const snapchatFromPage = async (url) => {
  const page = await fetchHtml(url, { timeout: 20000 })
  const video = page.meta.video
  const image = page.meta.image
  if (!video && !image) throw new Error('𝗦𝗻𝗮𝗽𝗰𝗵𝗮𝘁 𝗺𝗲𝗱𝗶𝗮 𝗻𝗼𝘁 𝗳𝗼𝘂𝗻𝗱 (𝗺𝗮𝘆𝗯𝗲 𝗽𝗿𝗶𝘃𝗮𝘁𝗲 𝗼𝗿 𝗹𝗶𝗻𝗸 𝗲𝘅𝗽𝗶𝗿𝗲𝗱).')
  return {
    title: page.meta.title || 'Snapchat',
    videoUrl: video || null,
    imageUrl: video ? null : image,
    thumbnail: image,
    source: 'snapchat-og'
  }
}

const genericFromPage = async (url) => {
  const page = await fetchHtml(url, { timeout: 20000 })
  const jsonLd = extractJsonLd(page.buffer.toString('utf8'))
  const videoLd = jsonLd.find((item) => item && (item.contentUrl || item.embedUrl))
  return {
    title: page.meta.title || 'Media',
    description: page.meta.description,
    videoUrl: page.meta.video || firstHttpUrl(videoLd?.contentUrl),
    imageUrl: page.meta.image,
    thumbnail: page.meta.image,
    source: 'open-graph'
  }
}

const scrapeFallback = async (platform, url) => {
  if (platform === 'youtube') return { platform, ...(await youtubeInfoFallback(url)) }
  if (platform === 'tiktok') {
    try {
      return { platform, ...(await tiktokFromPage(url)) }
    } catch {
      return { platform, ...(await tiktokFromTikwm(url)) }
    }
  }
  if (platform === 'instagram') return { platform, ...(await instagramFromPage(url)) }
  if (platform === 'facebook') return { platform, ...(await facebookFromPage(url)) }
  if (platform === 'snapchat') return { platform, ...(await snapchatFromPage(url)) }
  return { platform, ...(await genericFromPage(url)) }
}

const saveRemote = async (url, ext, max) => {
  const dest = tmpFile(ext)
  try {
    await downloadHttp(url, dest, max)
    return dest
  } catch (err) {
    safeUnlink(dest)
    throw err
  }
}

// ───────────────────────── Public Download API ─────────────────────────
export const probeMedia = async (url) => {
  const platform = detectPlatform(url)
  const tool = await pickYtDlpBin()
  if (tool) {
    try {
      const info = await ytDlpJson(url)
      if (info) {
        return {
          platform,
          title: info.title || info.fulltitle || 'Untitled',
          duration: info.duration,
          thumbnail: info.thumbnail,
          extractor: info.extractor,
          webpage: info.webpage_url || url,
          source: 'yt-dlp'
        }
      }
    } catch (err) {
      logger.warn(`yt-dlp probe failed: ${err.message}`)
    }
  }
  return scrapeFallback(platform, url)
}

export const downloadMedia = async (url, options = {}) => {
  cleanupOldDownloads()
  const wantAudio = options.audio === true
  const platform = detectPlatform(url)
  let file = null
  let info = { platform, title: 'Media', source: 'direct' }

  try {
    const tool = await pickYtDlpBin()
    if (tool) {
      try {
        logger.info(`Downloading via yt-dlp (${platform})`)
        const probed = await ytDlpJson(url).catch((err) => {
          logger.warn(`yt-dlp probe failed: ${err.message}`)
          return null
        })
        file = await ytDlpDownload(url, { audio: wantAudio })
        info = {
          platform,
          title: probed?.title || 'Media',
          duration: probed?.duration,
          thumbnail: probed?.thumbnail,
          source: 'yt-dlp'
        }
      } catch (err) {
        logger.warn(`yt-dlp download failed, fallback scrape: ${err.message}`)
        file = null
      }
    }

    if (!file) {
      try {
        info = await scrapeFallback(platform, url)
        const mediaUrl = wantAudio
          ? (info.audioUrl || info.videoUrl)
          : (info.videoUrl || info.imageUrl || info.audioUrl)
        if (!mediaUrl) throw new Error('No media URL found in page metadata.')

        const ext = wantAudio
          ? guessExt(mediaUrl, '.m4a')
          : guessExt(mediaUrl, info.imageUrl && !info.videoUrl ? '.jpg' : '.mp4')
        file = await saveRemote(mediaUrl, ext, wantAudio ? MAX_AUDIO : MAX_VIDEO)
      } catch (err) {
        if (tool) {
          logger.warn(`Standard extraction failed (${err.message}), forcing yt-dlp fallback...`)
          file = await ytDlpDownload(url, { audio: wantAudio })
          info = { platform, title: 'Universal Media', source: 'yt-dlp-fallback' }
        } else {
          throw err
        }
      }
    }

    const max = wantAudio ? MAX_AUDIO : MAX_VIDEO
    const size = assertSize(file, max, wantAudio ? 'Audio' : 'Media')
    const ext = path.extname(file).toLowerCase()
    const kind = wantAudio
      ? 'audio'
      : ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)
        ? 'image'
        : 'video'

    return {
      ...info,
      file,
      size,
      kind,
      fileName: `${sanitizeName(info.title, kind)}${ext || (wantAudio ? '.mp3' : '.mp4')}`
    }
  } catch (err) {
    safeUnlink(file)
    throw err
  }
}

export const downloadDocument = async (url) => {
  cleanupOldDownloads()
  const ext = guessExt(url, '')
  const dest = tmpFile(ext || '.bin')
  try {
    const result = await downloadHttp(url, dest, MAX_DOCUMENT)
    const size = assertSize(dest, MAX_DOCUMENT, 'Document')
    const mime = result.mime || 'application/octet-stream'
    const fileName = sanitizeName(result.fileName || `file${ext || ''}`, 'file')
    return { file: dest, size, mime, fileName, title: fileName, kind: 'document', source: 'http' }
  } catch (err) {
    safeUnlink(dest)
    throw err
  }
}

export const downloadSmart = async (url, options = {}) => {
  const platform = detectPlatform(url)
  if (options.document || (platform === 'generic' && options.forceDocument)) {
    return downloadDocument(url)
  }
  try {
    return await downloadMedia(url, options)
  } catch (err) {
    if (options.audio) throw err
    try {
      return await downloadDocument(url)
    } catch {
      throw err
    }
  }
}

export const describeResult = (result) => {
  const lines = [
    `*${result.title || 'Media'}*`,
    result.platform ? `𝗦𝗼𝘂𝗿𝗰𝗲: ${result.platform}` : null,
    result.kind ? `𝗧𝘆𝗽𝗲: ${result.kind}` : null,
    result.duration ? `𝗗𝘂𝗿𝗮𝘁𝗶𝗼𝗻: ${formatDuration(result.duration)}` : null,
    result.size ? `𝗦𝗶𝘇𝗲: ${formatBytes(result.size)}` : null,
    result.source ? `𝗘𝗻𝗴𝗶𝗻𝗲: ${result.source}` : null
  ]
  return lines.filter(Boolean).join('\n')
}

export default {
  extractUrl,
  detectPlatform,
  youtubeId,
  probeMedia,
  downloadMedia,
  downloadDocument,
  downloadSmart,
  describeResult,
  safeUnlink,
  cleanupOldDownloads,
  detectTools,
  installTools,
  formatBytes,
  formatDuration
}
