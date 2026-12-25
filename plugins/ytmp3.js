import { execFile } from 'child_process'
import { promisify } from 'util'
import path from 'path'
import fs from 'fs'
import config from '../config.js'
import logger from '../lib/print.js'
import { runWithLadder } from '../lib/ytladder.js'

const execFilePromise = promisify(execFile)

const YTDLP = path.join(config.binFolder || './bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
const TEMP_DIR = config.tempFolder || path.join(process.cwd(), 'temp')

const react = async (conn, m, emoji) => {
  try {
    await conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } })
  } catch {}
}

const resolveYoutubeCookies = () => {
  const dbDir = path.join(process.cwd(), 'database')
  const candidates = [
    path.join(dbDir, 'youtube-cookies.txt'),
    path.join(dbDir, 'cookies.txt')
  ]
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 0) return file
    } catch {}
  }
  return null
}

const findAudioFile = (dir, basePrefix) => {
  const matches = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(basePrefix) && !/\.(part|ytdl|temp)$/i.test(name))
    .map((name) => path.join(dir, name))
    .filter((file) => {
      try {
        return fs.statSync(file).isFile() && fs.statSync(file).size > 0
      } catch {
        return false
      }
    })
    .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)

  return matches[0] || null
}

const cleanupPrefix = (dir, basePrefix) => {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(basePrefix)) {
        try {
          fs.unlinkSync(path.join(dir, name))
        } catch {}
      }
    }
  } catch {}
}

let handler = async (m, { conn, args, usedPrefix, command }) => {
  const url = String(args?.[0] || '').trim()
  if (!url) {
    return conn.sendMessage(
      m.chat,
      { text: `🎵 *YouTube MP3 Downloader*\n\nUsage:\n*${usedPrefix}${command} <youtube_url>*` },
      { quoted: m }
    )
  }

  await react(conn, m, '⏳')
  fs.mkdirSync(TEMP_DIR, { recursive: true })

  const prefix = `audio_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  const outTemplate = path.join(TEMP_DIR, `${prefix}.%(ext)s`)
  const cookiesFile = resolveYoutubeCookies()

  const commonArgs = [
    '--no-playlist',
    '--no-warnings',
    '--no-cache-dir',
    '--retries', '3',
    '--fragment-retries', '3',
    '--socket-timeout', '20',
    '-f', 'ba/bestaudio/b/best',
    '-x',
    '--audio-format', 'mp3',
    '--audio-quality', '0',
    '-o', outTemplate
  ]

  if (cookiesFile) {
    commonArgs.push('--cookies', cookiesFile)
  }

  try {
    logger.info(`[YTMP3] Starting download for: ${url}`)
    const runOnce = async (a) => {
      try {
        return await execFilePromise(YTDLP, ['--js-runtimes', `node:${process.execPath}`, ...a], { timeout: 180000 })
      } catch (err) {
        if (/no such option|unrecognized arguments/i.test(String(err?.stderr || err?.message || ''))) {
          return await execFilePromise(YTDLP, a, { timeout: 180000 })
        }
        throw err
      }
    }
    // YouTube blocks datacenter IPs: retry with other clients / no cookies / looser format.
    await runWithLadder(runOnce, [...commonArgs, '--', url], { looseFormat: 'ba/b/ba*' })

    const filePath = findAudioFile(TEMP_DIR, prefix)
    if (!filePath) {
      throw new Error('Failed to download audio.')
    }

    const stats = fs.statSync(filePath)
    const fileName = path.basename(filePath)
    const ext = path.extname(fileName).toLowerCase()

    await conn.sendMessage(
      m.chat,
      {
        audio: fs.readFileSync(filePath),
        mimetype: ext === '.m4a' ? 'audio/mp4' : 'audio/mpeg',
        fileName,
        ptt: false
      },
      { quoted: m }
    )

    await react(conn, m, '✅')
  } catch (err) {
    logger.error(`[YTMP3] Error: ${err.message}`)
    await react(conn, m, '❌')
    await conn.sendMessage(m.chat, { text: `❌ Download failed: ${err.message}` }, { quoted: m })
  } finally {
    cleanupPrefix(TEMP_DIR, prefix)
  }
}

handler.help = ['ytmp3 <url>']
handler.tags = ['downloader']
handler.command = ['ytmp3']

export default handler
