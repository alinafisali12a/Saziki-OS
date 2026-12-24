// .ocr [lang] - extract text from an image (reply to it or send it with the caption)
// Uses tesseract.js (already a dependency). Languages: eng, ara, fra, spa ... ; default: ara+eng
import path from 'node:path'
import fs from 'node:fs'

const LANGS = { ar: 'ara', en: 'eng', fr: 'fra', es: 'spa', de: 'deu', it: 'ita', tr: 'tur', ru: 'rus', pt: 'por' }
const MAX_BYTES = 12 * 1024 * 1024
const CACHE = path.resolve(process.cwd(), 'tmp', 'tessdata')
let busy = 0

export const pickLang = (arg) => {
  const a = String(arg || '').toLowerCase()
  if (!a) return 'ara+eng'
  if (/^[a-z]{3}(\+[a-z]{3})*$/.test(a)) return a
  return LANGS[a] ? `${LANGS[a]}+eng` : null
}

let handler = async (m, { args, usedPrefix, command }) => {
  const q = m.quoted && /image/i.test(m.quoted.mtype || '') ? m.quoted : (/image/i.test(m.mtype || '') ? m : null)
  if (!q) return m.reply(`✦ *OCR*\n\n◈ Reply to an image with ${usedPrefix}${command}\n◈ ${usedPrefix}${command} en  - English only text\n◈ Languages: ${Object.keys(LANGS).join(', ')}\n▷ _Default: Arabic + English_`)
  const lang = pickLang(args[0])
  if (!lang) return m.reply('〘 ✕ 〙 *Unknown language.*')
  if (busy >= 1) { m.skipLimit = true; return m.reply('〘 ⚠ 〙 *OCR is busy, try again in a moment.*') }

  busy++
  await m.react?.('⏳')
  let worker
  try {
    const buf = await q.download()
    if (!buf?.length) throw new Error('download')
    if (buf.length > MAX_BYTES) { m.skipLimit = true; return m.reply('〘 ✕ 〙 *Image too large.*') }
    const mod = await import('tesseract.js')
    const T = mod.default?.createWorker ? mod.default : mod
    fs.mkdirSync(CACHE, { recursive: true })
    worker = await T.createWorker(lang, 1, { cachePath: CACHE, logger: () => {} })
    const { data } = await Promise.race([
      worker.recognize(buf),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 90000))
    ])
    const out = String(data?.text || '').trim()
    if (!out) { m.skipLimit = true; await m.react?.('✕'); return m.reply('〘 ✕ 〙 *No text found in the image.*') }
    await m.react?.('✓')
    return m.reply(`✦ *OCR*\n\n${out.slice(0, 3800)}`)
  } catch (e) {
    m.skipLimit = true
    await m.react?.('✕')
    return m.reply(e.message === 'timeout' ? '〘 ✕ 〙 *OCR timed out.*' : '〘 ✕ 〙 *OCR failed. Language data may be unavailable (needs internet on first use).*')
  } finally {
    busy--
    try { await worker?.terminate() } catch {}
  }
}

handler.help = ['ocr']
handler.tags = ['tools']
handler.command = ['ocr', 'totext', 'imgtotext']
handler.cooldown = 8
handler.limit = 1
handler.description = 'Extract text from an image'

export default handler
