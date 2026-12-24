import { execFile } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import config from '../config.js'
import logger from '../lib/print.js'
import { downloadQueue, enqueue } from '../lib/queue.js'
import { ensureGalleryDl, galleryDlLastError, galleryDlEnv } from '../lib/installer.js'


const COOKIE_FILES = [
  path.join(process.cwd(), 'database', 'instagram-cookies.txt'),
  path.join(process.cwd(), 'cookies.txt')
]
const MAX_SEND = 5
const IMG = /\.(jpe?g|png|webp|gif)$/i
const VID = /\.(mp4|mov|webm|mkv)$/i

const run = (file, args, timeout = 120_000, env = process.env) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 32 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '')
        return reject(err)
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
  })

// lib/installer.js owns the binary: it finds gallery-dl in bin/ (or PATH) and downloads it into bin/ if missing.
const getTool = async () => {
  if (process.env.GALLERY_DL_PATH) return process.env.GALLERY_DL_PATH
  const tool = (await ensureGalleryDl()) || null
  if (!tool) {
    throw new Error(`gallery-dl install failed: ${galleryDlLastError() || 'unknown reason'}`)
  }
  return tool
}

const cookiesFile = () => COOKIE_FILES.find((f) => fs.existsSync(f)) || null

const walk = (dir) => {
  const out = []
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = fs.statSync(p)
    if (st.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out.sort()
}

const cleanUrl = (raw) => {
  try {
    const u = new URL(raw)
    return `${u.origin}${u.pathname}`
  } catch {
    return raw
  }
}

const friendly = (err) => {
  const t = String(err?.stderr || err?.message || err)
  if (/gallery-dl install failed/.test(t)) return t.slice(0, 900)
  if (/login|401|403|rate.?limit|checkpoint|cookies/i.test(t)) {
    return 'Instagram requires a login for this post. Put a cookies.txt (Netscape format) in the bot\'s database folder and try again.'
  }
  if (/404|not found/i.test(t)) return 'Post not found (deleted or private).'
  if (/timed? ?out|ETIMEDOUT/i.test(t)) return 'Timed out.'
  return t.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)
}

let handler = async (m, { conn, args, usedPrefix, command }) => {
  const url = args[0]
  if (!url || !/instagram\.com/i.test(url)) {
    return m.reply(`📸 *Instagram Downloader*\n\nUsage:\n*${usedPrefix}${command} <instagram_url>*\n\nExample:\n*${usedPrefix}${command} https://instagram.com/p/xxxx*`)
  }

  await m.react('⏳')
  const tempDir = config.tempFolder || './temp'
  const sessionDir = path.join(tempDir, `ig_${Date.now()}`)
  fs.mkdirSync(sessionDir, { recursive: true })

  try {
    const tool = await getTool()
    const cookies = cookiesFile()
    const args2 = ['-d', sessionDir]
    if (cookies) args2.push('--cookies', cookies)
    args2.push(cleanUrl(url))

    await enqueue(downloadQueue, () => run(tool, args2, 180_000, galleryDlEnv()), {
      onWait: (pos) => m.reply(`🕒 Server is busy — you are #${pos} in the queue ...`).catch(() => {})
    })

    const files = walk(sessionDir).filter((f) => IMG.test(f) || VID.test(f))
    if (!files.length) throw new Error('No media found (account may be private).')

    const limit = Math.min(files.length, MAX_SEND)
    for (let i = 0; i < limit; i++) {
      const f = files[i]
      const caption = `📸 ${i + 1}/${limit}${files.length > limit ? ` (of ${files.length})` : ''}`
      const payload = VID.test(f) ? { video: { url: f }, caption } : { image: { url: f }, caption }
      await conn.sendMessage(m.chat, payload, { quoted: m })
    }
    await m.react('✅')
  } catch (err) {
    logger.error(`[IG] Error: ${err.message}`)
    await m.react('❌')
    m.reply(`❌ Failed: ${friendly(err)}`)
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true })
  }
}

handler.help = ['igmge <url>']
handler.tags = ['downloader']
handler.command = ['igmge']
export default handler
