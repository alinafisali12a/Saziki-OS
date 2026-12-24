import ffmpeg from 'fluent-ffmpeg'
import path from 'path'
import fs from 'fs'
import config from '../config.js'
import logger from '../lib/print.js'

let handler = async (m, { conn, usedPrefix, command }) => {
  if (!m.quoted || m.quoted.mtype !== 'videoMessage') {
    return m.reply(`🎬 *Video Compressor*\n\nPlease reply to a video message with this command.`)
  }

  await m.react('🎬')
  await m.reply('⏳ Compressing video, please wait...')

  const tempDir = config.tempFolder || './temp'
  const inputPath = path.join(tempDir, `in_${Date.now()}.mp4`)
  const outputPath = path.join(tempDir, `out_${Date.now()}.mp4`)

  try {
    const buffer = await m.quoted.download()
    fs.writeFileSync(inputPath, buffer)

    // ضغط الفيديو باستخدام fluent-ffmpeg
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions([
          '-vcodec libx264',
          '-crf 28', // جودة أقل = حجم أقل
          '-preset fast',
          '-acodec aac',
          '-b:a 64k'
        ])
        .on('end', resolve)
        .on('error', reject)
        .save(outputPath)
    })

    const stats = fs.statSync(outputPath)
    const origSize = (buffer.length / 1024 / 1024).toFixed(2)
    const newSize = (stats.size / 1024 / 1024).toFixed(2)

    await conn.sendMessage(m.chat, {
      video: { url: outputPath },
      caption: `✅ *Video Compressed*\n\n📉 Original: ${origSize} MB\n📊 Compressed: ${newSize} MB`
    }, { quoted: m })

    await m.react('✅')
  } catch (err) {
    logger.error(`[Compress] Error: ${err.message}`)
    await m.react('❌')
    m.reply(`❌ Failed to compress video: ${err.message}`)
  } finally {
    if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath)
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath)
  }
}

handler.help = ['press']
handler.tags = ['tools']
handler.command = ['press']
export default handler