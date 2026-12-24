import gplay from 'google-play-scraper'
import fs from 'fs'
import path from 'path'
import config from '../config.js'
import logger from '../lib/print.js'

const userStates = new Map()

// دالة لإضافة التفاعل (Reaction)
const react = async (conn, m, emoji) => {
  try {
    await conn.sendMessage(m.chat, {
      react: { text: emoji, key: m.key }
    })
  } catch (err) {
    // تجاهل الأخطاء إذا فشل التفاعل
  }
}

const downloadApk = async (m, conn, appId) => {
  if (userStates.get(m.sender) === 'downloading') return
  userStates.set(m.sender, 'downloading')

  try {
    // 1. وضع تفاعل الانتظار
    await react(conn, m, '⏳')

    const apiKey = encodeURIComponent('free_key@maher_apis')
    const apiUrl = `https://api.nexoracle.com/downloader/apk?q=${appId}&apikey=${apiKey}`
    
    const res = await fetch(apiUrl)
    
    const contentType = res.headers.get('content-type')
    if (!contentType || !contentType.includes('application/json')) {
        throw new Error('API returned an invalid response (HTML instead of JSON).')
    }

    const json = await res.json()

    if (!json.status || !json.result || !json.result.dllink) {
      throw new Error('Could not find a direct download link for this app.')
    }

    const apkUrl = json.result.dllink
    const appTitle = json.result.name || appId

    const tempDir = config.tempFolder || './temp'
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true })
    const filePath = path.join(tempDir, `${appId}_${Date.now()}.apk`)

    const apkRes = await fetch(apkUrl)
    if (!apkRes.ok) throw new Error(`HTTP ${apkRes.status}`)
    
    const buffer = Buffer.from(await apkRes.arrayBuffer())
    fs.writeFileSync(filePath, buffer)

    // 2. إرسال الملف (بدون رسائل نصية إضافية)
    await conn.sendMessage(m.chat, {
      document: { url: filePath },
      mimetype: 'application/vnd.android.package-archive',
      fileName: `${appTitle.replace(/[^a-zA-Z0-9]/g, '_')}.apk`,
      caption: `📱 *${appTitle}*\n🔗 *Package:* ${appId}\n\n⚠️ Install at your own risk.`
    }, { quoted: m })

    // 3. تغيير التفاعل إلى النجاح
    await react(conn, m, '✅')

    // 4. حذف الملف المؤقت
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)

  } catch (error) {
    logger.error(`[PlayStore] Download error: ${error.message}`)
    
    // في حال الخطأ، نضع تفاعل خطأ ونرسل رسالة واحدة توضح السبب
    await react(conn, m, '❌')
    await conn.sendMessage(m.chat, { text: `❌ Download failed: ${error.message}` }, { quoted: m })
  } finally {
    setTimeout(() => userStates.delete(m.sender), 2000)
  }
}

let handler = async (m, { conn, args, usedPrefix, command }) => {
  const query = args.join(' ')
  
  if (!query) {
    return conn.sendMessage(m.chat, { 
      text: `📱 *Play Store Downloader*\n\nUsage:\n*${usedPrefix}${command} <app name>*\n\nExample:\n*${usedPrefix}${command} WhatsApp*` 
    }, { quoted: m })
  }

  // وضع تفاعل البحث فوراً
  await react(conn, m, '🔍')

  try {
    // البحث في المتجر
    const results = await gplay.search({ term: query, num: 1 })

    if (!results || results.length === 0) {
      await react(conn, m, '❌')
      return conn.sendMessage(m.chat, { text: `❌ No apps found for "*${query}*".` }, { quoted: m })
    }

    const bestMatch = results[0]
    
    // بدء التحميل (سيقوم بتحديث التفاعل من 🔍 إلى ⏳ ثم ✅)
    await downloadApk(m, conn, bestMatch.appId)

  } catch (error) {
    logger.error(`[PlayStore] Search error: ${error.message}`)
    await react(conn, m, '❌')
    await conn.sendMessage(m.chat, { text: `❌ Search error: ${error.message}` }, { quoted: m })
  }
}

handler.help = ['play <app name>']
handler.tags = ['downloader']
handler.command = ['playstore']

export default handler