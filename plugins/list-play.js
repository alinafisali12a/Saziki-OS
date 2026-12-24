import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import JSZip from 'jszip'
import config from '../config.js'
import logger from '../lib/print.js'

const LOCAL_YTDLP = path.join(config.binFolder || './bin', 'yt-dlp')
const YTDLP_BIN = fs.existsSync(LOCAL_YTDLP) ? LOCAL_YTDLP : 'yt-dlp'
const COOKIES_PATH = path.join(process.cwd(), 'database', 'youtube-cookies.txt')
const TIMEOUT_MS = 15 * 60 * 1000
const EDIT_INTERVAL_MS = 4000

const cleanPlaylistUrl = (url) => {
  try {
    const urlObj = new URL(url)
    const listId = urlObj.searchParams.get('list')
    if (listId) {
      return `https://www.youtube.com/playlist?list=${listId}`
    }
    return url
  } catch {
    return url
  }
}

const formatBytes = (bytes) => {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 2)} ${units[i]}`
}

const buildBar = (percent, length = 10) => {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  const filled = Math.round((clamped / 100) * length)
  return `${'▰'.repeat(filled)}${'▱'.repeat(Math.max(0, length - filled))} ${clamped}%`
}

const getAllFiles = (dirPath, arrayOfFiles = []) => {
  if (!fs.existsSync(dirPath)) return arrayOfFiles
  const files = fs.readdirSync(dirPath)
  for (const file of files) {
    const fullPath = path.join(dirPath, file)
    if (fs.statSync(fullPath).isDirectory()) {
      getAllFiles(fullPath, arrayOfFiles)
    } else {
      arrayOfFiles.push(fullPath)
    }
  }
  return arrayOfFiles
}

const usage = (prefix, cmd) => [
  '⌘ *𝗣𝗟𝗔𝗬𝗟𝗜𝗦𝗧 𝗗𝗢𝗪𝗡𝗟𝗢𝗔𝗗𝗘𝗥* ⌘',
  '',
  `> ◈ *Command:* ${prefix}${cmd} <playlist_url> [mp4|mp3]`,
  '> ◈ *Formats:* `mp4` (Video) • `mp3` (Audio)',
  '',
  '✦ *𝗘𝗫𝗔𝗠𝗣𝗟𝗘𝗦*',
  `▷ _${prefix}${cmd} https://youtube.com/playlist?list=xxx mp3_`,
  `▷ _${prefix}${cmd} https://youtube.com/playlist?list=xxx mp4_`
].join('\n')

const runYtDlp = (args, onProgress) =>
  new Promise((resolve, reject) => {
    const proc = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    let currentItem = null
    let totalItems = null
    let lastPercent = null

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {}
      reject(new Error('Playlist download timed out after 15 minutes.'))
    }, TIMEOUT_MS)

    const parseLine = (line) => {
      const itemMatch = /Downloading item (\d+) of (\d+)/i.exec(line)
      if (itemMatch) {
        currentItem = Number(itemMatch[1])
        totalItems = Number(itemMatch[2])
        lastPercent = 0
        onProgress?.({ currentItem, totalItems, percent: lastPercent })
        return
      }

      const pctMatch = /\[download\]\s+(\d+(?:\.\d+)?)%/i.exec(line)
      if (pctMatch) {
        lastPercent = Math.floor(Number(pctMatch[1]))
        onProgress?.({ currentItem, totalItems, percent: lastPercent })
      }
    }

    proc.stdout.on('data', (chunk) => {
      const lines = chunk.toString().split(/\r?\n/)
      for (const line of lines) if (line.trim()) parseLine(line)
    })

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })

    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })

    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`))
    })
  })

let handler = async (m, { conn, args, usedPrefix = '.', command = 'playlist' }) => {
  let url = args[0]
  const type = (args[1] || 'mp4').toLowerCase()

  if (!url || !/youtube\.com\/playlist|youtu\.be|youtube\.com\/watch/i.test(url)) {
    return m.reply(usage(usedPrefix, command))
  }

  if (!['mp4', 'mp3'].includes(type)) {
    return m.reply('〘 ✕ 〙 *Invalid Format*\n▷ Please specify either *mp4* (video) or *mp3* (audio).')
  }

  url = cleanPlaylistUrl(url)
  await m.react('⏳').catch(() => {})

  const statusMsg = await conn
    .sendMessage(
      m.chat,
      {
        text: [
          '⌘ *𝗣𝗥𝗘𝗣𝗔𝗥𝗜𝗡𝗚 𝗣𝗟𝗔𝗬𝗟𝗜𝗦𝗧* ⌘',
          '',
          `> ✦ *Format:* ${type.toUpperCase()}`,
          '> ✦ *Engine:* yt-dlp Streamer',
          '> ✦ *Status:* Fetching playlist metadata...'
        ].join('\n')
      },
      { quoted: m.raw || m }
    )
    .catch(() => null)

  const statusKey = statusMsg?.key || null
  let lastEditAt = 0
  let lastEditText = ''

  const editStatus = async (text, force = false) => {
    const now = Date.now()
    if (!force && now - lastEditAt < EDIT_INTERVAL_MS) return
    if (text === lastEditText) return
    lastEditAt = now
    lastEditText = text

    if (!statusKey) {
      await m.reply(text).catch(() => {})
      return
    }
    try {
      await conn.sendMessage(m.chat, { text, edit: statusKey })
    } catch {
      await m.reply(text).catch(() => {})
    }
  }

  const tempDir = config.tempFolder || './temp'
  const sessionDir = path.join(tempDir, `playlist_${Date.now()}`)
  let zipPath = null

  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true })

  try {
    const ytdlpArgs = ['--js-runtimes', 'node', '--ignore-errors', '--no-warnings']

    if (fs.existsSync(COOKIES_PATH)) {
      ytdlpArgs.push('--cookies', COOKIES_PATH)
    }

    if (type === 'mp3') {
      ytdlpArgs.push('-x', '--audio-format', 'mp3', '--audio-quality', '0')
    } else {
      ytdlpArgs.push(
        '-f',
        'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
        '--merge-output-format',
        'mp4'
      )
    }

    ytdlpArgs.push('-o', path.join(sessionDir, '%(title)s.%(ext)s'), url)

    logger.info(`[Playlist] Spawning yt-dlp for ${url} (${type})`)

    await runYtDlp(ytdlpArgs, ({ currentItem, totalItems, percent }) => {
      const lines = [
        '⌘ *𝗗𝗢𝗪𝗡𝗟𝗢𝗔𝗗𝗜𝗡𝗚 𝗣𝗟𝗔𝗬𝗟𝗜𝗦𝗧* ⌘',
        '',
        `> ✦ *Format:* ${type.toUpperCase()}`,
        currentItem && totalItems ? `> ✦ *Track:* ${currentItem} / ${totalItems}` : null,
        percent !== null ? `> ✦ *Progress:* ${buildBar(percent)}` : '> ✦ *Status:* Processing media stream...'
      ].filter(Boolean)

      editStatus(lines.join('\n')).catch(() => {})
    })

    const allFiles = getAllFiles(sessionDir)
    if (allFiles.length === 0) {
      throw new Error('No files were downloaded. The playlist might be private, empty, or restricted.')
    }

    await m.react('🗜️').catch(() => {})
    await editStatus(
      [
        '⌘ *𝗣𝗔𝗖𝗞𝗔𝗚𝗜𝗡𝗚 𝗔𝗥𝗖𝗛𝗜𝗩𝗘* ⌘',
        '',
        `> ✦ *Tracks:* ${allFiles.length} Files Downloaded`,
        `> ✦ *Format:* ${type.toUpperCase()}`,
        '> ✦ *Status:* Compressing into ZIP archive...'
      ].join('\n'),
      true
    )

    const zip = new JSZip()
    for (const filePath of allFiles) {
      const fileName = path.basename(filePath)
      zip.file(fileName, fs.readFileSync(filePath))
    }

    const zipContent = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    zipPath = path.join(tempDir, `playlist_${Date.now()}.zip`)
    fs.writeFileSync(zipPath, zipContent)

    const zipSize = formatBytes(fs.statSync(zipPath).size)

    await editStatus(
      [
        '⌘ *𝗨𝗣𝗟𝗢𝗔𝗗𝗜𝗡𝗚 𝗔𝗥𝗖𝗛𝗜𝗩𝗘* ⌘',
        '',
        `> ✦ *Tracks:* ${allFiles.length} Files`,
        `> ✦ *Size:* ${zipSize}`,
        '> ✦ *Status:* Sending ZIP package to WhatsApp...'
      ].join('\n'),
      true
    )

    const caption = [
      '⌘ *𝗣𝗟𝗔𝗬𝗟𝗜𝗦𝗧 𝗔𝗥𝗖𝗛𝗜𝗩𝗘* ⌘',
      '',
      `> ◈ *Tracks:* ${allFiles.length} Files`,
      `> ◈ *Format:* ${type.toUpperCase()}`,
      `> ◈ *Archive Size:* ${zipSize}`,
      '> ◈ *Compression:* DEFLATE (ZIP)',
      '',
      '▷ _Extract the ZIP archive to access your media files._'
    ].join('\n')

    await conn.sendMessage(
      m.chat,
      {
        document: { url: zipPath },
        mimetype: 'application/zip',
        fileName: `Saziki_Playlist_${type.toUpperCase()}_${Date.now()}.zip`,
        caption
      },
      { quoted: m.raw || m }
    )

    await editStatus(
      `〘 ✓ 〙 *Playlist Complete*\n▷ Packaged and sent *${allFiles.length}* ${type.toUpperCase()} files (${zipSize}).`,
      true
    )
    await m.react('✅').catch(() => {})
  } catch (err) {
    logger.error(`[Playlist] Error: ${err.message}`)
    await m.react('❌').catch(() => {})

    const cleanErr = String(err.message || 'Unknown error').slice(0, 400)
    await editStatus(
      [
        '〘 ✕ 〙 *𝗣𝗟𝗔𝗬𝗟𝗜𝗦𝗧 𝗙𝗔𝗜𝗟𝗘𝗗*',
        '',
        `> ◈ *Error:* ${cleanErr}`
      ].join('\n'),
      true
    )
  } finally {
    try {
      if (zipPath && fs.existsSync(zipPath)) fs.unlinkSync(zipPath)
    } catch {}
    try {
      if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true })
    } catch {}
  }
}

handler.help = ['playlist <url> [mp4/mp3]']
handler.tags = ['downloader']
handler.command = ['playlist']
handler.cooldown = 60000

export default handler