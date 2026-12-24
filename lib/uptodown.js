import { createWriteStream, promises as fs } from 'fs'
import path from 'path'
import crypto from 'crypto'
import { pipeline } from 'stream/promises'
import { Readable } from 'stream'
import logger from './print.js'

const BASE_URL = 'https://en.uptodown.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────
const safeFetch = async (url, options = {}) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
        ...(options.headers || {})
      }
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    return res
  } finally {
    clearTimeout(timer)
  }
}

const safeFilename = (name) => name.replace(/[^a-zA-Z0-9._-]/g, '_')

// ─────────────────────────────────────────────────────────
// Search Apps
// ─────────────────────────────────────────────────────────
export const searchApps = async (query) => {
  const url = `${BASE_URL}/android/search?query=${encodeURIComponent(query)}`
  const res = await safeFetch(url)
  const html = await res.text()

  const results = []
  // استخراج البطاقات بناءً على بنية Uptodown الحالية
  const regex = /<div[^>]*class="[^"]*item[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/gi
  let match

  while ((match = regex.exec(html)) !== null && results.length < 10) {
    const block = match[1]
    
    // استخراج الرابط والاسم
    const linkMatch = block.match(/<a[^>]*href="([^"]+)"[^>]*title="([^"]+)"/i)
    if (!linkMatch) continue
    const [, relativeUrl, name] = linkMatch
    
    // التأكد من أن الرابط ينتمي لـ Uptodown وليس رابط خارجي
    if (!relativeUrl.includes('uptodown.com') && !relativeUrl.startsWith('/')) continue

    const appUrl = relativeUrl.startsWith('/') ? `${BASE_URL}${relativeUrl}` : relativeUrl
    const idMatch = appUrl.match(/\/([^/]+)\/android/)
    const appId = idMatch ? idMatch[1] : null
    if (!appId) continue

    // التحقق من عدم التكرار
    if (results.some(r => r.id === appId)) continue

    const descMatch = block.match(/<p[^>]*>([^<]+)<\/p>/i)
    const versionMatch = block.match(/<span[^>]*class="[^"]*version[^"]*"[^>]*>([^<]+)<\/span>/i)

    results.push({
      id: appId,
      name: name.trim(),
      url: appUrl,
      description: descMatch ? descMatch[1].trim() : '',
      version: versionMatch ? versionMatch[1].trim() : 'غير معروف'
    })
  }

  return results
}

// ─────────────────────────────────────────────────────────
// Get App Details
// ─────────────────────────────────────────────────────────
export const getAppDetails = async (appId) => {
  const url = `${BASE_URL}/${appId}/android`
  const res = await safeFetch(url)
  const html = await res.text()

  const titleMatch = html.match(/<h1[^>]*class="[^"]*name[^"]*"[^>]*>([^<]+)<\/h1>/i)
  const versionMatch = html.match(/<span[^>]*class="[^"]*version[^"]*"[^>]*>([^<]+)<\/span>/i)
  const descMatch = html.match(/<div[^>]*class="[^"]*description[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
  const iconMatch = html.match(/<img[^>]*class="[^"]*icon[^"]*"[^>]*src="([^"]+)"/i)
  
  let description = 'لا يوجد وصف'
  if (descMatch) {
    description = descMatch[1].replace(/<[^>]+>/g, '').trim()
  }

  return {
    id: appId,
    name: titleMatch ? titleMatch[1].trim() : appId,
    version: versionMatch ? versionMatch[1].trim() : 'الأحدث',
    description: description.slice(0, 200) + (description.length > 200 ? '...' : ''),
    icon: iconMatch ? iconMatch[1] : null,
    pageUrl: url
  }
}

// ─────────────────────────────────────────────────────────
// Resolve Download URL
// ─────────────────────────────────────────────────────────
export const resolveDownload = async (appId) => {
  const url = `${BASE_URL}/${appId}/android/download`
  const res = await safeFetch(url)
  const html = await res.text()

  // البحث عن زر التحميل المباشر
  const dlMatch = html.match(/href="(https:\/\/dw\.uptodown\.com\/dwn\/[^"]+)"/i)
  if (!dlMatch) {
    throw new Error('لم يتم العثور على رابط تحميل مباشر. قد يكون التطبيق غير متاح للتحميل حالياً أو تم تغيير بنية الموقع.')
  }

  return dlMatch[1].replace(/&amp;/g, '&')
}

// ─────────────────────────────────────────────────────────
// Download APK
// ─────────────────────────────────────────────────────────
export const downloadApk = async (downloadUrl, options = {}) => {
  const maxBytes = options.maxBytes || 100 * 1024 * 1024 // 100MB default
  const tempFolder = options.tempFolder || './temp'
  const appName = options.appName || 'app'
  const version = options.version || 'latest'

  const filename = safeFilename(`${appName}_${version}_${Date.now()}.apk`)
  const filePath = path.join(tempFolder, filename)

  // 1. Start Request
  const res = await safeFetch(downloadUrl)
  
  // 2. Validate Content-Length
  const contentLength = Number(res.headers.get('content-length') || 0)
  if (contentLength > maxBytes) {
    throw new Error(`حجم الملف (${(contentLength / 1024 / 1024).toFixed(1)} MB) يتجاوز الحد الأقصى المسموح.`)
  }

  // 3. Validate Content-Type (Some hosts return application/octet-stream)
  const contentType = res.headers.get('content-type') || ''
  if (!contentType.includes('apk') && !contentType.includes('octet-stream') && !contentType.includes('zip')) {
    throw new Error('الرابط لا يشير إلى ملف APK صالح (Content-Type غير متوقع).')
  }

  // 4. Stream to Disk
  let downloadedBytes = 0
  const stream = Readable.fromWeb(res.body)
  
  const transform = new (await import('stream')).Transform({
    transform(chunk, encoding, callback) {
      downloadedBytes += chunk.length
      if (downloadedBytes > maxBytes) {
        return callback(new Error('تم إيقاف التحميل: تجاوز حجم الملف الحد الأقصى أثناء التنزيل.'))
      }
      callback(null, chunk)
    }
  })

  await pipeline(stream, transform, createWriteStream(filePath))

  // 5. Verify it's actually a ZIP/APK (PK header)
  const fileHandle = await fs.open(filePath, 'r')
  const buffer = Buffer.alloc(4)
  await fileHandle.read(buffer, 0, 4, 0)
  await fileHandle.close()

  if (buffer[0] !== 0x50 || buffer[1] !== 0x4B) { // 'PK'
    await fs.unlink(filePath).catch(() => {})
    throw new Error('الملف الذي تم تحميله ليس ملف APK/ZIP صالح (تأكد من أن الموقع لم يحظر التحميل).')
  }

  // 6. Calculate SHA-256
  const hash = crypto.createHash('sha256')
  const fileStream = (await import('fs')).createReadStream(filePath)
  for await (const chunk of fileStream) {
    hash.update(chunk)
  }
  const sha256 = hash.digest('hex')

  return {
    filePath,
    filename,
    size: downloadedBytes,
    sha256
  }
}

// ─────────────────────────────────────────────────────────
// Cleanup
// ─────────────────────────────────────────────────────────
export const cleanupDownload = async (filePath) => {
  if (!filePath) return
  try {
    await fs.unlink(filePath)
    logger.info(`[uptodown] Cleaned up temp file: ${path.basename(filePath)}`)
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn(`[uptodown] Failed to cleanup file: ${err.message}`)
    }
  }
}