import { downloadMedia, safeUnlink, formatBytes } from '../lib/downloader.js'
import logger from '../lib/print.js'
import fs from 'fs'

let handler = async (m, { conn, args, usedPrefix, command }) => {
  const url = args[0]
  if (!url) return m.reply(`Usage: ${usedPrefix}${command} <youtube_url>`)

  await m.reply('⏳ Downloading video, please wait...')

  let result = null
  try {
    result = await downloadMedia(url, { audio: false })

    if (!result || !result.file) {
      throw new Error('Download failed: No file generated.')
    }

    const stats = fs.statSync(result.file)
    if (stats.size === 0) {
      throw new Error('Downloaded file is empty.')
    }

    // إرسال الفيديو كملف واتساب
    await conn.sendMessage(m.chat, {
      video: { url: result.file },
      mimetype: 'video/mp4',
      caption: `✅ *Download Successful!*\n📦 Size: ${formatBytes(stats.size)}\n⚙️ Engine: ${result.source || 'Unknown'}`
    }, { quoted: m })

  } catch (err) {
    logger.error(`[YTMP4] Error: ${err.message}`)
    await m.reply(`❌ Failed to download:\n${err.message}`)
  } finally {
    // حذف الملف المؤقت بعد الإرسال أو الفشل
    if (result && result.file) {
      safeUnlink(result.file)
    }
  }
}

handler.help = ['ytmp4 <url>']
handler.tags = ['downloader']
handler.command = ['ytmp4']

export default handler