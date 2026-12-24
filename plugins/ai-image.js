/**
 * plugins/aiimage.js
 * AI images with free providers and automatic fallback.
 *
 *   .imagine <prompt>            text to image   (aliases: draw, aiimg)
 *   .imagine a cat ar:16:9       aspect ratio 1:1 (default), 16:9, 9:16, 4:3, 3:4
 *   .imgedit <instruction>       edit the replied / attached image (alias: aiedit)
 *   .anime | .ghibli | .cartoon | .pixar | .sketch | .pixel | .comic | .cyberpunk | .oilpaint | .clay
 *                                restyle the replied / attached image
 *   .styles                      list of styles
 *   .aiimg                       owner panel: status | on | off | cap <free> <premium> | reset
 *
 * Providers (tried in order, first success wins; a provider that hits its quota is paused until midnight UTC):
 *   1. Cloudflare Workers AI   env CF_ACCOUNT_ID + CF_API_TOKEN   (free 10,000 neurons/day, generate + edit)
 *   2. Pollinations            env POLLINATIONS_API_KEY optional  (generate only)
 *   3. AI Horde                env HORDE_API_KEY optional         (generate + edit, slow, anonymous works)
 *
 * Cost: handler.limit = 1 per image (premium is unlimited through the normal limit system).
 * Extra protection: per user daily cap (env AIIMG_FREE_DAY=6, AIIMG_PREM_DAY=30), max parallel jobs (AIIMG_PARALLEL=2).
 * Needs ffmpeg for resizing / converting images.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { ensureFFmpeg } from '../lib/installer.js'
import limitPremium from '../lib/limitPremium.js'

const CF_ID = () => process.env.CF_ACCOUNT_ID || ''
const CF_TOKEN = () => process.env.CF_API_TOKEN || ''
const POLL_KEY = () => process.env.POLLINATIONS_API_KEY || ''
const HORDE_KEY = () => process.env.HORDE_API_KEY || '0000000000'
const FREE_DAY = Math.max(1, Number(process.env.AIIMG_FREE_DAY) || 6)
const PREM_DAY = Math.max(1, Number(process.env.AIIMG_PREM_DAY) || 30)
const PARALLEL = Math.max(1, Number(process.env.AIIMG_PARALLEL) || 2)
const MAX_PROMPT = 600
const MAX_INPUT_BYTES = 15 * 1024 * 1024
const STORE_FILE = path.join(process.cwd(), 'database', 'aiimg.json')

const okMsg = (t) => `〘 ✓ 〙 *${t}*`
const errMsg = (t) => `〘 ✕ 〙 *${t}*`
const warnMsg = (t) => `〘 ⚠ 〙 *${t}*`
const busyMsg = (t) => `〘 ⏳ 〙 *${t}*`
const hint = (t) => `▷ _${t}_`
const sec = (t) => `✦ *${t}*`

// ───────────── store ─────────────
const utcDay = () => new Date().toISOString().slice(0, 10)
const nextUtcMidnight = () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) }

let state = null
let saveTimer = null
const load = () => {
  if (state) return state
  let raw = {}
  try { raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) } catch { /* new file */ }
  state = {
    enabled: raw.enabled !== false,
    freeDay: Number(raw.freeDay) || FREE_DAY,
    premDay: Number(raw.premDay) || PREM_DAY,
    day: raw.day || utcDay(),
    users: raw.users && typeof raw.users === 'object' ? raw.users : {},
    stats: raw.stats && typeof raw.stats === 'object' ? raw.stats : {},
    paused: raw.paused && typeof raw.paused === 'object' ? raw.paused : {},
    total: Number(raw.total) || 0
  }
  return state
}
const rollDay = () => {
  const s = load()
  if (s.day !== utcDay()) { s.day = utcDay(); s.users = {}; s.stats = {}; s.paused = {} }
  return s
}
const save = () => {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true })
      const tmp = `${STORE_FILE}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(load(), null, 2))
      fs.renameSync(tmp, STORE_FILE)
    } catch { /* ignore */ }
  }, 800)
  saveTimer.unref?.()
}
const bump = (name, field) => {
  const s = rollDay()
  s.stats[name] = s.stats[name] || { ok: 0, fail: 0 }
  s.stats[name][field]++
  save()
}
const pause = (name) => { const s = rollDay(); s.paused[name] = nextUtcMidnight(); save() }
const isPaused = (name) => { const s = rollDay(); const t = s.paused[name]; if (t && t > Date.now()) return true; if (t) { delete s.paused[name]; save() } return false }

// ───────────── safety ─────────────
const BLOCK = /\b(nude|nudes|naked|nsfw|porn|porno|sex|sexy|sexual|xxx|hentai|erotic|topless|bottomless|genital\w*|boob\w*|breast\w*|nipple\w*|penis|vagina|lingerie|undress\w*|strip(ping|per)?|fetish|bdsm|rape|gore|beheading)\b/i
const BLOCK_EDIT = /(remove|take off|without)\s+(her|his|their|the)?\s*(cloth|shirt|dress|bra|pants|underwear)/i
const unsafe = (text, edit) => BLOCK.test(text) || (edit && BLOCK_EDIT.test(text))

// ───────────── helpers ─────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const fetchT = async (url, opt = {}, ms = 60000) => {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), ms)
  try { return await fetch(url, { ...opt, signal: ctl.signal }) } finally { clearTimeout(t) }
}

class QuotaError extends Error {}

const sniff = (buf) => {
  if (!buf || buf.length < 12) return ''
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return ''
}

/** Reads width and height of PNG or JPEG without any library. */
export const imageSize = (buf) => {
  const kind = sniff(buf)
  if (kind === 'png') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
  if (kind === 'jpg') {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const marker = buf[i + 1]
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }
      i += 2 + buf.readUInt16BE(i + 2)
    }
  }
  return null
}

const runFfmpeg = (bin, args, input) => new Promise((resolve, reject) => {
  const p = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  const out = []
  let err = ''
  p.stdout.on('data', (d) => out.push(d))
  p.stderr.on('data', (d) => { err += d.toString().slice(-400) })
  p.on('error', reject)
  p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg failed: ${err.trim().split('\n').pop()}`))))
  p.stdin.on('error', () => {})
  p.stdin.end(input)
})

/** Scales an image to fit inside maxSide, sides divisible by `div`, outputs jpg (or png). */
export const prepImage = async (buf, maxSide, div = 16, fmt = 'jpg') => {
  const bin = await ensureFFmpeg()
  if (!bin) throw new Error('ffmpeg is not available on this host.')
  const vf = `scale=w=${maxSide}:h=${maxSide}:force_original_aspect_ratio=decrease:force_divisible_by=${div}`
  const args = ['-v', 'error', '-i', 'pipe:0', '-vf', vf, '-frames:v', '1']
  if (fmt === 'png') args.push('-f', 'image2pipe', '-c:v', 'png', 'pipe:1')
  else args.push('-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '3', 'pipe:1')
  return runFfmpeg(bin, args, buf)
}

const toSendable = async (buf) => {
  const k = sniff(buf)
  if (k === 'png' || k === 'jpg') return buf
  const bin = await ensureFFmpeg()
  if (!bin) return buf
  return runFfmpeg(bin, ['-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '2', 'pipe:1'], buf)
}

// ───────────── aspect ratio ─────────────
const RATIOS = {
  '1:1': { cf: [1024, 1024], horde: [512, 512], pol: [1024, 1024] },
  '16:9': { cf: [1024, 576], horde: [576, 320], pol: [1280, 720] },
  '9:16': { cf: [576, 1024], horde: [320, 576], pol: [720, 1280] },
  '4:3': { cf: [1024, 768], horde: [512, 384], pol: [1024, 768] },
  '3:4': { cf: [768, 1024], horde: [384, 512], pol: [768, 1024] }
}

export const parsePrompt = (text) => {
  let ratio = '1:1'
  const cleaned = String(text || '').replace(/(?:^|\s)(?:ar:|--ar\s*=?\s*)(\d{1,2}):(\d{1,2})(?=\s|$)/gi, (_, a, b) => {
    const key = `${a}:${b}`
    if (RATIOS[key]) ratio = key
    return ' '
  }).replace(/\s+/g, ' ').trim()
  return { prompt: cleaned, ratio }
}

// ───────────── translation (Arabic script to English) ─────────────
const ARABIC = /[\u0600-\u06FF]/

const cfRun = async (model, body, ms = 60000) => {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ID()}/ai/run/${model}`
  const headers = { Authorization: `Bearer ${CF_TOKEN()}` }
  let init
  if (body instanceof FormData) init = { method: 'POST', headers, body }
  else init = { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
  const res = await fetchT(url, init, ms)
  if (res.status === 429 || res.status === 402) throw new QuotaError(`Cloudflare quota (${res.status})`)
  const ctype = res.headers.get('content-type') || ''
  if (ctype.startsWith('image/')) {
    if (!res.ok) throw new Error(`Cloudflare ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }
  const j = await res.json().catch(() => null)
  if (!res.ok || !j || j.success === false) {
    const msg = j?.errors?.[0]?.message || `HTTP ${res.status}`
    if (/neurons|quota|daily|limit/i.test(msg) || res.status === 429) throw new QuotaError(`Cloudflare: ${msg}`)
    throw new Error(`Cloudflare: ${msg}`)
  }
  return j.result
}

export const toEnglish = async (text) => {
  if (!ARABIC.test(text) || !CF_ID() || !CF_TOKEN() || isPaused('cloudflare')) return text
  try {
    const r = await cfRun('@cf/meta/m2m100-1.2b', { text, source_lang: 'arabic', target_lang: 'english' }, 20000)
    const out = String(r?.translated_text || '').trim()
    return out || text
  } catch { return text }
}

// ───────────── providers ─────────────
const b64buf = (s) => Buffer.from(String(s).replace(/^data:[^,]+,/, ''), 'base64')

const cfImageResult = (r) => {
  if (Buffer.isBuffer(r)) return r
  const data = r?.image || r?.images?.[0]
  if (!data) throw new Error('Cloudflare returned no image')
  return b64buf(data)
}

const cfForm = (fields, image) => {
  const f = new FormData()
  for (const [k, v] of Object.entries(fields)) f.append(k, String(v))
  if (image) f.append('input_image_0', new Blob([image.buf], { type: image.type }), `input.${image.type === 'image/png' ? 'png' : 'jpg'}`)
  return f
}

const PROVIDERS = [
  {
    name: 'cloudflare',
    label: 'Cloudflare FLUX',
    ready: () => Boolean(CF_ID() && CF_TOKEN()),
    canEdit: true,
    async generate({ prompt, ratio }) {
      const [w, h] = RATIOS[ratio].cf
      if (ratio === '1:1' && !process.env.CF_IMAGE_MODEL) {
        try { return cfImageResult(await cfRun('@cf/black-forest-labs/flux-1-schnell', { prompt, steps: 6 })) } catch (e) { if (e instanceof QuotaError) throw e }
      }
      const model = process.env.CF_IMAGE_MODEL || '@cf/black-forest-labs/flux-2-klein-4b'
      return cfImageResult(await cfRun(model, cfForm({ prompt, width: w, height: h })))
    },
    async edit({ prompt, image }) {
      const prepared = await prepImage(image, 1024, 16)
      const size = imageSize(prepared)
      const fields = { prompt }
      if (size) { fields.width = size.w; fields.height = size.h }
      const model = process.env.CF_EDIT_MODEL || '@cf/black-forest-labs/flux-2-klein-4b'
      return cfImageResult(await cfRun(model, cfForm(fields, { buf: prepared, type: 'image/jpeg' })))
    }
  },
  {
    name: 'pollinations',
    label: 'Pollinations',
    ready: () => true,
    canEdit: false,
    async generate({ prompt, ratio }) {
      const [w, h] = RATIOS[ratio].pol
      const url = `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?model=flux&width=${w}&height=${h}&nologo=true&seed=${Math.floor(Math.random() * 1e6)}`
      const headers = POLL_KEY() ? { Authorization: `Bearer ${POLL_KEY()}` } : {}
      const res = await fetchT(url, { headers }, 90000)
      if (res.status === 429 || res.status === 402) throw new QuotaError(`Pollinations (${res.status})`)
      if (res.status === 401 || res.status === 403) throw new QuotaError('Pollinations needs an API key')
      if (!res.ok) throw new Error(`Pollinations HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (!sniff(buf)) throw new Error('Pollinations returned no image')
      return buf
    }
  },
  {
    name: 'horde',
    label: 'AI Horde',
    ready: () => true,
    canEdit: true,
    async generate({ prompt, ratio }) {
      const [w, h] = RATIOS[ratio].horde
      return hordeRun({ prompt, params: { width: w, height: h, steps: 25, n: 1, cfg_scale: 7 } })
    },
    async edit({ prompt, image }) {
      const prepared = await prepImage(image, 512, 64)
      const size = imageSize(prepared) || { w: 512, h: 512 }
      return hordeRun({
        prompt,
        source_image: prepared.toString('base64'),
        source_processing: 'img2img',
        params: { width: size.w, height: size.h, steps: 25, n: 1, cfg_scale: 7, denoising_strength: 0.6 }
      })
    }
  }
]

const HORDE = 'https://aihorde.net/api/v2'
const hordeRun = async (payload) => {
  const headers = { apikey: HORDE_KEY(), 'content-type': 'application/json', 'Client-Agent': 'SazikiBot:1.0:owner' }
  const start = await fetchT(`${HORDE}/generate/async`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...payload, nsfw: false, censor_nsfw: true, r2: false, slow_workers: true, trusted_workers: false })
  }, 30000)
  const sj = await start.json().catch(() => ({}))
  if (start.status === 429) throw new QuotaError('AI Horde rate limit')
  if (!start.ok || !sj.id) throw new Error(`AI Horde: ${sj.message || start.status}`)
  const deadline = Date.now() + 180000
  while (Date.now() < deadline) {
    await sleep(4000)
    const r = await fetchT(`${HORDE}/generate/check/${sj.id}`, { headers }, 20000).catch(() => null)
    const c = await r?.json().catch(() => null)
    if (c?.faulted) throw new Error('AI Horde job failed')
    if (c?.done) {
      const f = await fetchT(`${HORDE}/generate/status/${sj.id}`, { headers }, 30000)
      const fj = await f.json().catch(() => ({}))
      const g = fj.generations?.[0]
      if (!g?.img) throw new Error('AI Horde returned no image')
      if (g.censored) throw new Error('The result was filtered by the safety check.')
      if (/^https?:/.test(g.img)) {
        const imgRes = await fetchT(g.img, {}, 30000)
        return Buffer.from(await imgRes.arrayBuffer())
      }
      return b64buf(g.img)
    }
  }
  fetchT(`${HORDE}/generate/status/${sj.id}`, { method: 'DELETE', headers }, 10000).catch(() => {})
  throw new Error('AI Horde queue is too long right now')
}

/** Runs the chain. Returns { buffer, provider }. */
export const runChain = async (kind, args) => {
  const errors = []
  for (const p of PROVIDERS) {
    if (!p.ready() || isPaused(p.name)) continue
    if (kind === 'edit' && !p.canEdit) continue
    try {
      const raw = await p[kind](args)
      if (!sniff(raw)) throw new Error('not an image')
      bump(p.name, 'ok')
      return { buffer: raw, provider: p }
    } catch (e) {
      bump(p.name, 'fail')
      if (e instanceof QuotaError) pause(p.name)
      errors.push(`${p.label}: ${e.message}`)
    }
  }
  const err = new Error(errors.length ? errors.join(' | ') : 'No image provider is configured.')
  err.tried = errors.length
  throw err
}

// ───────────── styles ─────────────
export const STYLES = {
  anime: { desc: 'anime illustration', text: 'Transform this image into a high quality anime illustration, clean line art, vibrant cel shading, keep the same person, pose and composition' },
  ghibli: { desc: 'Studio Ghibli look', text: 'Redraw this image as a soft hand painted Studio Ghibli style scene, warm pastel colors, gentle lighting, keep the same subject and composition' },
  cartoon: { desc: 'cartoon', text: 'Turn this image into a colorful cartoon, bold outlines, flat colors, expressive features, keep the same subject and composition' },
  pixar: { desc: '3D animated movie character', text: 'Turn this image into a 3D animated movie style render, smooth skin, big expressive eyes, soft studio lighting, keep the same subject and composition' },
  sketch: { desc: 'pencil sketch', text: 'Convert this image into a detailed black and white pencil sketch on paper, keep the same subject and composition' },
  pixel: { desc: 'pixel art', text: 'Convert this image into 16 bit pixel art with a limited color palette, keep the same subject and composition' },
  comic: { desc: 'comic book', text: 'Turn this image into a comic book panel, halftone dots, bold ink outlines, dynamic colors, keep the same subject and composition' },
  cyberpunk: { desc: 'cyberpunk neon', text: 'Restyle this image as cyberpunk, neon lights, night city mood, magenta and cyan glow, keep the same subject and composition' },
  oilpaint: { desc: 'oil painting', text: 'Repaint this image as a classic oil painting with visible brush strokes, rich colors, keep the same subject and composition' },
  clay: { desc: 'clay figure', text: 'Turn this image into a handmade claymation figure, soft plasticine texture, studio lighting, keep the same subject and composition' }
}

const ALIASES = {
  draw: 'imagine', aiimg: 'imagine', imagine: 'imagine',
  imgedit: 'edit', aiedit: 'edit', edit: 'edit',
  styles: 'styles', aistyles: 'styles',
  aiimgadmin: 'admin', aiimg_admin: 'admin'
}
for (const k of Object.keys(STYLES)) ALIASES[k] = `style:${k}`

// ───────────── queue ─────────────
let running = 0
const waiting = []
const acquire = () => new Promise((resolve) => {
  if (running < PARALLEL) { running++; resolve(0); return }
  waiting.push(resolve)
  resolve.pos = waiting.length
})
const release = () => {
  const next = waiting.shift()
  if (next) next(0)
  else running = Math.max(0, running - 1)
}
const busyUsers = new Set()

// ───────────── command ─────────────
const userKey = (m) => {
  limitPremium.getUserProfile(m, m.pushName)
  return limitPremium.resolveCanonicalKey({ pn: m.senderPn, lid: m.senderLid, sender: m.sender }) || m.sender
}

const MEDIA_OK = new Set(['imageMessage', 'stickerMessage'])
const findImage = (m) => {
  for (const c of [m, m.quoted]) {
    if (c && MEDIA_OK.has(c.mtype) && typeof c.download === 'function') return c
    if (c && c.mtype === 'documentMessage' && /image\//.test(c.message?.documentMessage?.mimetype || '') && typeof c.download === 'function') return c
  }
  return null
}

const statusText = () => {
  const s = rollDay()
  const lines = [sec('AI IMAGE STATUS'), '', `> ◈ Enabled: ${s.enabled ? 'yes' : 'no'}`, `> ◈ Daily cap per user: ${s.freeDay} free / ${s.premDay} premium`, `> ◈ Images today: ${Object.values(s.users).reduce((a, b) => a + b, 0)}`, `> ◈ Total ever: ${s.total}`, '']
  for (const p of PROVIDERS) {
    const st = s.stats[p.name] || { ok: 0, fail: 0 }
    const state = !p.ready() ? 'not configured' : isPaused(p.name) ? 'paused until 00:00 UTC' : 'ready'
    lines.push(`✦ *${p.label}*: ${state}  (ok ${st.ok}, failed ${st.fail})${p.canEdit ? '' : ' [generate only]'}`)
  }
  lines.push('', hint('Owner: .aiimg on | off | cap <free> <premium> | reset'))
  return lines.join('\n')
}

const handler = async (m, { conn, text, usedPrefix, command, isOwner }) => {
  const quoted = m.raw || m
  const reply = (t) => conn.sendMessage(m.chat, { text: t }, { quoted })
  let mode = ALIASES[String(command || '').toLowerCase()] || 'imagine'
  if (String(command || '').toLowerCase() === 'aiimg' && /^(on|off|cap|reset|status)(\s|$)/i.test(String(text || '').trim()) && isOwner) mode = 'admin'
  if (String(command || '').toLowerCase() === 'aiimg' && !String(text || '').trim() && isOwner) mode = 'admin'
  const pfx = usedPrefix || '.'

  if (mode === 'admin') {
    if (!isOwner) { m.skipLimit = true; return reply(errMsg('Owner only')) }
    m.skipLimit = true
    const [sub, a, b] = String(text || '').trim().split(/\s+/)
    const s = rollDay()
    if (sub === 'on' || sub === 'off') { s.enabled = sub === 'on'; save(); return reply(okMsg(`AI images ${sub}`)) }
    if (sub === 'cap') {
      const f = Math.floor(Number(a)); const p = Math.floor(Number(b) || f)
      if (!f || f < 1) return reply(warnMsg(`Usage: ${pfx}aiimg cap <free> <premium>`))
      s.freeDay = f; s.premDay = Math.max(f, p); save(); return reply(okMsg(`Caps: ${s.freeDay} free / ${s.premDay} premium per day`))
    }
    if (sub === 'reset') { s.users = {}; s.paused = {}; save(); return reply(okMsg('Daily counters and provider pauses reset')) }
    return reply(statusText())
  }

  if (mode === 'styles') {
    m.skipLimit = true
    return reply([
      sec('AI IMAGE STYLES'), '',
      ...Object.entries(STYLES).map(([k, v]) => `◈ ${pfx}${k} - ${v.desc}`), '',
      `◈ ${pfx}imgedit <instruction> - free edit`,
      `◈ ${pfx}imagine <prompt> - text to image`, '',
      hint('Reply to a photo with a style command. Arabic prompts are translated automatically.')
    ].join('\n'))
  }

  const s = rollDay()
  if (!s.enabled && !isOwner) { m.skipLimit = true; return reply(warnMsg('AI images are turned off right now')) }
  if (!PROVIDERS.some((p) => p.ready())) { m.skipLimit = true; return reply(errMsg('No image provider is configured')) }

  const key = userKey(m)
  const premium = limitPremium.isPremiumUser(m, isOwner)
  const cap = premium ? s.premDay : s.freeDay
  const used = s.users[key] || 0
  if (!isOwner && used >= cap) {
    m.skipLimit = true
    return reply([warnMsg('Daily AI image cap reached'), `> ◈ Used: ${used} / ${cap}`, '', hint(premium ? 'Try again after 00:00 UTC.' : 'Premium users get a higher daily cap. Cap resets at 00:00 UTC.')].join('\n'))
  }
  if (busyUsers.has(key)) { m.skipLimit = true; return reply(warnMsg('You already have an image in progress')) }

  let kind = 'generate'
  let styleName = ''
  let promptRaw = String(text || '').trim()
  let image = null

  if (mode === 'edit' || mode.startsWith('style:')) {
    kind = 'edit'
    const found = findImage(m)
    if (!found) { m.skipLimit = true; return reply(warnMsg(`Reply to a photo with ${pfx}${command}${mode === 'edit' ? ' <instruction>' : ''}`)) }
    if (mode.startsWith('style:')) styleName = mode.slice(6)
    if (mode === 'edit' && !promptRaw) { m.skipLimit = true; return reply(warnMsg(`Tell me what to change, for example: ${pfx}imgedit make the sky sunset orange`)) }
    try {
      image = await found.download()
      if (!image || !image.length) throw new Error('empty')
      if (image.length > MAX_INPUT_BYTES) { m.skipLimit = true; return reply(errMsg('Image is too large (max 15 MB)')) }
    } catch { m.skipLimit = true; return reply(errMsg('Could not download the image')) }
    if (!PROVIDERS.some((p) => p.ready() && p.canEdit)) { m.skipLimit = true; return reply(errMsg('No provider with image editing is configured')) }
  } else if (!promptRaw) {
    m.skipLimit = true
    return reply([sec('AI IMAGE'), '', `◈ ${pfx}imagine a lion wearing a crown`, `◈ ${pfx}imagine futuristic city at night ar:16:9`, `◈ ${pfx}imgedit <instruction> (reply to a photo)`, `◈ ${pfx}styles - anime, ghibli, cartoon and more`].join('\n'))
  }

  if (promptRaw.length > MAX_PROMPT) { m.skipLimit = true; return reply(warnMsg(`Prompt is too long (max ${MAX_PROMPT} characters)`)) }
  const parsed = parsePrompt(promptRaw)
  if (unsafe(parsed.prompt, kind === 'edit')) { m.skipLimit = true; return reply(errMsg('This request is not allowed')) }

  busyUsers.add(key)
  let status = null
  try {
    const pos = await acquire()
    void pos
    const note = waiting.length ? ` (queue: ${waiting.length})` : ''
    status = await conn.sendMessage(m.chat, { text: busyMsg(`${kind === 'edit' ? 'Editing' : 'Generating'} your image, please wait${note}`) }, { quoted })
    try { await m.react?.('⏳') } catch { /* optional */ }

    let english = await toEnglish(parsed.prompt)
    if (unsafe(english, kind === 'edit')) { m.skipLimit = true; return reply(errMsg('This request is not allowed')) }
    if (styleName) english = `${STYLES[styleName].text}${english ? `. ${english}` : ''}`
    else if (kind === 'edit') english = `${english}. Keep the rest of the image unchanged.`

    const { buffer, provider } = await runChain(kind, { prompt: english, ratio: parsed.ratio, image })
    const out = await toSendable(buffer)

    s.users[key] = (s.users[key] || 0) + 1
    s.total++
    save()

    const title = styleName ? `${STYLES[styleName].desc}` : parsed.prompt.slice(0, 120)
    const caption = [okMsg(kind === 'edit' ? 'Edited' : 'Generated'), `> ✦ ${title}`, `> ◈ via ${provider.label}`, !isOwner ? `> ◈ Today: ${s.users[key]} / ${cap}` : ''].filter(Boolean).join('\n')
    await conn.sendMessage(m.chat, { image: out, caption }, { quoted })
    try { await m.react?.('✅') } catch { /* optional */ }
    if (status?.key) conn.sendMessage(m.chat, { delete: status.key }).catch(() => {})
  } catch (e) {
    m.skipLimit = true
    try { await m.react?.('❌') } catch { /* optional */ }
    const msg = e?.tried ? 'All image providers are busy or out of free quota right now. Try again in a few minutes.' : String(e?.message || e).slice(0, 200)
    await reply([errMsg('Image failed'), `> ◈ ${msg}`].join('\n'))
    if (isOwner && e?.message) await reply(`> ◈ Details: ${String(e.message).slice(0, 400)}`)
  } finally {
    busyUsers.delete(key)
    release()
  }
}

handler.help = ['imagine <prompt>', 'imgedit <instruction>', 'anime', 'ghibli', 'cartoon', 'pixar', 'styles']
handler.tags = ['ai']
handler.command = ['imagine', 'draw', 'aiimg', 'imgedit', 'aiedit', 'styles', 'aistyles', 'aiimgadmin', ...Object.keys(STYLES)]
handler.limit = 1
handler.cooldown = 4000
handler.description = 'AI image generation, editing and restyling with free providers'

export default handler
