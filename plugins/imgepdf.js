import fs from 'fs'
import path from 'path'
import PDFDocument from 'pdfkit'
import config from '../config.js'
import logger from '../lib/print.js'

// مخزن مؤقت لجلسات المستخدمين
const sessions = new Map()

let handler = async (m, { conn, args, usedPrefix, command }) => {
  const action = args[0]?.toLowerCase()
  const sender = m.sender

  // 1. إلغاء الجلسة
  if (action === 'cancel') {
    if (sessions.has(sender)) {
      sessions.delete(sender)
      return m.reply('❌ PDF session cancelled.')
    }
    return m.reply('⚠️ You don\'t have an active session.')
  }

  // 2. إنهاء وإنشاء ملف PDF
  if (action === 'done') {
    const session = sessions.get(sender)
    if (!session || session.images.length === 0) {
      return m.reply('⚠️ No images in your session. Send images with .pdf first.')
    }

    await m.react('⏳')
    await m.reply(`⏳ Generating PDF with ${session.images.length} images...`)

    const tempDir = config.tempFolder || './temp'
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true })
    
    const pdfPath = path.join(tempDir, `doc_${Date.now()}.pdf`)

    try {
      // إنشاء مستند PDF
      const doc = new PDFDocument({ autoFirstPage: false })
      const writeStream = fs.createWriteStream(pdfPath)
      doc.pipe(writeStream)

      // إضافة الصور إلى الـ PDF
      for (const imgBuffer of session.images) {
        const img = doc.openImage(imgBuffer)
        // ضبط حجم الصفحة ليكون بنفس حجم الصورة
        doc.addPage({ size: [img.width, img.height], margin: 0 })
        doc.image(img, 0, 0)
      }

      doc.end()

      // الانتظار حتى ينتهي حفظ الملف
      await new Promise((resolve, reject) => {
        writeStream.on('finish', resolve)
        writeStream.on('error', reject)
      })

      // إرسال الملف
      await conn.sendMessage(m.chat, {
        document: { url: pdfPath },
        mimetype: 'application/pdf',
        fileName: `Images_${Date.now()}.pdf`,
        caption: `✅ *PDF Generated Successfully*\n📄 Pages: ${session.images.length}`
      }, { quoted: m })

      await m.react('✅')
      
    } catch (err) {
      logger.error(`[Img2PDF] Error: ${err.message}`)
      await m.react('❌')
      m.reply(`❌ Failed to generate PDF: ${err.message}`)
    } finally {
      // تنظيف الملفات والجلسة
      if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath)
      sessions.delete(sender)
    }
    return
  }

  // 3. إضافة صورة إلى الجلسة
  const isImage = m.mtype === 'imageMessage'
  const isQuotedImage = m.quoted && m.quoted.mtype === 'imageMessage'

  if (isImage || isQuotedImage) {
    await m.react('📥')
    
    // إنشاء جلسة جديدة إذا لم تكن موجودة
    if (!sessions.has(sender)) {
      sessions.set(sender, { images: [] })
    }

    const session = sessions.get(sender)

    try {
      // تحميل الصورة
      const buffer = isQuotedImage ? await m.quoted.download() : await m.download()
      
      if (!buffer) throw new Error('Failed to download image.')

      session.images.push(buffer)
      
      return m.reply(`✅ Image added to PDF session.\n📸 Total images: *${session.images.length}*\n\n_Send more images, or send *${usedPrefix}pdf done* to generate the PDF._`)
    } catch (err) {
      logger.error(`[Img2PDF] Download error: ${err.message}`)
      return m.reply(`❌ Failed to download image: ${err.message}`)
    }
  }

  // 4. رسالة المساعدة (إذا لم يتم إرسال صورة أو أمر معروف)
  const activeSession = sessions.get(sender)
  const statusMsg = activeSession 
    ? `🟢 *Active Session:* ${activeSession.images.length} image(s).\nSend more images or *${usedPrefix}pdf done* to finish.`
    : `🔴 *No active session.*`

  await m.reply(
    `📄 *Image to PDF Converter*\n\n` +
    `1. Send or reply to an image with *${usedPrefix}pdf* to add it.\n` +
    `2. Repeat for multiple images.\n` +
    `3. Send *${usedPrefix}pdf done* to get your PDF.\n\n` +
    `*Other options:*\n` +
    `• *${usedPrefix}pdf cancel* - Cancel session\n\n` +
    `${statusMsg}`
  )
}

handler.help = ['pdf', 'pdf done', 'pdf cancel']
handler.tags = ['tools']
handler.command = ['pdf', 'img2pdf']
handler.description = 'Convert multiple images into a single PDF file'

export default handler