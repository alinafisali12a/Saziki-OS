// .removebg [sticker]  - remove image background (local ONNX model, optional remove.bg fallback)
// .hd                  - enlarge + denoise + sharpen an image with ffmpeg (no AI, no quota)
//
// removebg needs:  npm i @imgly/background-removal-node   (AGPL-3.0, runs fully on this server)
// optional env:    REMOVEBG_API_KEY (remove.bg free key, used only if the local model is missing/fails)
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { ensureFFmpeg } from '../lib/installer.js'

const MAX_IN = 15 * 1024 * 1024
const RBG_MAX_SIDE = 1600
const HD_MAX_SIDE = 2560
let busy = 0
let ffmpegBin = null

const getFFmpeg = async () => {
  if (ffmpegBin) return ffmpegBin
  ffmpegBin = process.env.FFMPEG_PATH || (await ensureFFmpeg().catch(() => null)) || (fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg')
  return ffmpegBin
}

const runFFmpeg = async (args, timeout = 60000) => {
  const bin = await getFFmpeg()
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-nostdin', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { err = (err + d).slice(-400) })
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('ffmpeg timeout')) }, timeout)
    p.on('error', (e) => { clearTimeout(t); reject(e) })
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err}`)) })
  })
}

export const sniffMime = (b) => {
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg'
  if (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP') return 'image/webp'
  return null
}

// Filter that caps the longest side without ever enlarging
export const capFilter = (max) => `scale='if(gt(iw,ih),min(${max},iw),-2)':'if(gt(iw,ih),-2,min(${max},ih))':flags=lanczos`

export const hdFilter = (max = HD_MAX_SIDE) =>
  // 2x enlarge (capped), light denoise, then sharpen
  `scale='max(iw,min(iw*2,if(gt(iw,ih),${max},${Math.round(max * 0.75)})))':-2:flags=lanczos,hqdn3d=1.2:1.2:3:3,unsharp=5:5:0.8:5:5:0.0`

const getImage = async (m) => {
  const q = m.quoted && /image/i.test(m.quoted.mtype || '') ? m.quoted : (/image/i.test(m.mtype || '') ? m : null)
  if (!q) return null
  const buf = await q.download()
  return buf?.length ? buf : null
}

const withTmp = async (fn) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'imgt-'))
  try { return await fn(dir) } finally { fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) }
}

// ---------- removebg ----------
let imgly = null
const loadImgly = async () => {
  if (imgly) return imgly
  const mod = await import('@imgly/background-removal-node')
  imgly = mod.removeBackground || mod.default?.removeBackground || mod.default
  if (typeof imgly !== 'function') throw new Error('bad module')
  return imgly
}

const localRemove = async (png) => {
  const fn = await loadImgly()
  const blob = new Blob([png], { type: 'image/png' })
  const out = await fn(blob, { model: 'small', output: { format: 'image/png' } })
  return Buffer.from(await out.arrayBuffer())
}

const apiRemove = async (png) => {
  const key = process.env.REMOVEBG_API_KEY
  if (!key) throw new Error('no key')
  const fd = new FormData()
  fd.append('image_file', new Blob([png], { type: 'image/png' }), 'in.png')
  fd.append('size', 'auto')
  const res = await fetch('https://api.remove.bg/v1.0/removebg', { method: 'POST', headers: { 'X-Api-Key': key }, body: fd, signal: AbortSignal.timeout(45000) })
  if (!res.ok) throw new Error(`remove.bg ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

export const removeBg = async (input) => withTmp(async (dir) => {
  const inp = path.join(dir, 'in')
  const outp = path.join(dir, 'in.png')
  await fsp.writeFile(inp, input)
  await runFFmpeg(['-i', inp, '-vf', capFilter(RBG_MAX_SIDE), '-frames:v', '1', outp])
  const png = await fsp.readFile(outp)
  try { return await localRemove(png) } catch (e) {
    if (process.env.REMOVEBG_API_KEY) return apiRemove(png)
    throw e
  }
})

// ---------- hd ----------
export const enhance = async (input) => withTmp(async (dir) => {
  const inp = path.join(dir, 'in')
  const outp = path.join(dir, 'out.jpg')
  await fsp.writeFile(inp, input)
  await runFFmpeg(['-i', inp, '-vf', hdFilter(), '-frames:v', '1', '-q:v', '2', outp])
  return fsp.readFile(outp)
})

let handler = async (m, { conn, args, usedPrefix, command }) => {
  const isHd = command === 'hd' || command === 'enhance'
  let buf
  try { buf = await getImage(m) } catch { buf = null }
  if (!buf) {
    return m.reply(isHd
      ? `✦ *HD*\n\n◈ Reply to an image with ${usedPrefix}${command}\n▷ _Enlarges 2x, reduces noise and sharpens. It does not invent new details._`
      : `✦ *REMOVE BG*\n\n◈ Reply to an image with ${usedPrefix}${command}\n◈ ${usedPrefix}${command} sticker  - get a sticker\n▷ _Result is a transparent PNG._`)
  }
  if (buf.length > MAX_IN) { m.skipLimit = true; return m.reply('〘 ✕ 〙 *Image too large.*') }
  if (busy >= 1) { m.skipLimit = true; return m.reply('〘 ⚠ 〙 *Busy with another image, try again in a moment.*') }

  busy++
  await m.react?.('⏳')
  try {
    if (isHd) {
      const out = await enhance(buf)
      await conn.sendMessage(m.chat, { document: out, mimetype: 'image/jpeg', fileName: 'hd.jpg', caption: '〘 ✓ 〙 *HD done.*' }, { quoted: m.raw })
    } else {
      const out = await removeBg(buf)
      if ((args[0] || '').toLowerCase() === 'sticker') {
        await conn.sendSticker(m.chat, out, { packname: 'SazikiBot', author: 'removebg' }, m.raw)
      } else {
        await conn.sendMessage(m.chat, { document: out, mimetype: 'image/png', fileName: 'no-bg.png', caption: '〘 ✓ 〙 *Background removed.*' }, { quoted: m.raw })
      }
    }
    await m.react?.('✓')
  } catch (e) {
    m.skipLimit = true
    await m.react?.('✕')
    const missing = /Cannot find (module|package)|ERR_MODULE_NOT_FOUND/.test(e.message || '')
    return m.reply(missing
      ? '〘 ✕ 〙 *Background removal is not installed on this server yet.* (owner: npm i @imgly/background-removal-node)'
      : '〘 ✕ 〙 *Could not process this image.*')
  } finally {
    busy--
  }
}

handler.help = ['removebg', 'hd']
handler.tags = ['tools']
handler.command = ['removebg', 'rmbg', 'nobg', 'hd', 'enhance']
handler.cooldown = 10
handler.limit = 1
handler.description = 'Remove background / enhance image'

export default handler
