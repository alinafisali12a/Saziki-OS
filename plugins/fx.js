/**
 * plugins/fx.js
 * Sound effects for voice notes, songs and videos, powered by ffmpeg (no API, no key).
 *
 *   .fx                       list of effects
 *   .fx bass                  reply to a voice / audio / video
 *   .fx bass:4                strength from 1 to 5 (default 3)
 *   .fx bass+echo             combine up to 3 effects
 *   .fx fast:1.5              speed (0.5 to 3), pitch changes too: use tempo:1.5 to keep the pitch
 *
 * You can also send the media with the command as its caption.
 * Env (optional): FX_MAX_AUDIO_SEC (300), FX_MAX_VIDEO_SEC (90), FX_MAX_MB (30), FFMPEG_PATH
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { ensureFFmpeg } from '../lib/installer.js'

const MAX_AUDIO_SEC = Math.max(10, Number(process.env.FX_MAX_AUDIO_SEC) || 300)
const MAX_VIDEO_SEC = Math.max(5, Number(process.env.FX_MAX_VIDEO_SEC) || 90)
const MAX_BYTES = Math.max(1, Number(process.env.FX_MAX_MB) || 30) * 1024 * 1024
const MAX_CHAIN = 3
const SR = 48000

const okMsg = (t) => `〘 ✓ 〙 *${t}*`
const errMsg = (t) => `〘 ✕ 〙 *${t}*`
const warnMsg = (t) => `〘 ⚠ 〙 *${t}*`
const busyMsg = (t) => `〘 ⏳ 〙 *${t}*`
const hint = (t) => `▷ _${t}_`
const sec = (t) => `✦ *${t}*`

const busy = new Set()

// ───────────── effects ─────────────
const clamp = (n, a, b) => Math.min(b, Math.max(a, n))

/** atempo only accepts 0.5..2 per stage, so chain stages. */
export const tempoChain = (f) => {
  const stages = []
  let left = f
  while (left > 2) { stages.push(2); left /= 2 }
  while (left < 0.5) { stages.push(0.5); left /= 0.5 }
  stages.push(Number(left.toFixed(4)))
  return stages.map((s) => `atempo=${s}`).join(',')
}

const rate = (f) => `asetrate=${Math.round(SR * f)},aresample=${SR}`

/** Each effect returns { af, speed } where speed is the net duration change (2 = twice as fast). */
export const EFFECTS = {
  bass: { desc: 'strong bass', make: (n) => ({ af: `bass=g=${5 + n * 3}:f=110:w=0.6,alimiter=limit=0.9`, speed: 1 }) },
  deep: { desc: 'deep voice', make: (n) => { const f = 1 - 0.06 * n; return { af: `${rate(f)},${tempoChain(1 / f)}`, speed: 1 } } },
  chipmunk: { desc: 'high squeaky voice', make: (n) => { const f = 1 + 0.12 * n; return { af: rate(f), speed: f } } },
  nightcore: { desc: 'faster and higher', make: (n) => { const f = 1 + 0.05 * n; return { af: rate(f), speed: f } } },
  slow: { desc: 'slowed down (lower pitch)', make: (n) => { const f = 1 - 0.04 * n; return { af: rate(f), speed: f } } },
  robot: { desc: 'robot voice', make: () => ({ af: `afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75`, speed: 1 }) },
  echo: { desc: 'echo', make: (n) => ({ af: `aecho=0.8:0.88:${n * 120}|${n * 240}:0.4|0.3`, speed: 1 }) },
  reverb: { desc: 'room reverb', make: (n) => ({ af: `aecho=0.8:${(0.5 + n * 0.08).toFixed(2)}:20|40|60|80|120:0.4|0.3|0.25|0.2|0.1`, speed: 1 }) },
  telephone: { desc: 'old phone call', make: () => ({ af: 'highpass=f=400,lowpass=f=3400,acompressor,volume=1.6', speed: 1 }) },
  underwater: { desc: 'underwater', make: (n) => ({ af: `lowpass=f=${900 - n * 100},vibrato=f=5:d=0.5`, speed: 1 }) },
  reverse: { desc: 'plays backwards', make: () => ({ af: 'areverse', speed: 1, reverse: true }) },
  loud: { desc: 'louder and balanced', make: () => ({ af: 'loudnorm=I=-14:TP=-1.5:LRA=11', speed: 1 }) },
  fast: { desc: 'speed (fast:1.5), pitch changes', param: true, make: (v) => { const f = clamp(v, 0.5, 3); return { af: rate(f), speed: f } } },
  tempo: { desc: 'speed without changing pitch (tempo:1.5)', param: true, make: (v) => { const f = clamp(v, 0.5, 3); return { af: tempoChain(f), speed: f } } }
}

const ALIASES = { bassboost: 'bass', basse: 'bass', pitchdown: 'deep', squirrel: 'chipmunk', sped: 'nightcore', slowed: 'slow', phone: 'telephone', rewind: 'reverse', speed: 'fast', normalize: 'loud', volume: 'loud' }

/** ".fx bass:4+echo" -> { steps: [{name, af, speed, reverse}], error } */
export function parseEffects(args) {
  const raw = (Array.isArray(args) ? args : String(args || '').split(/\s+/)).join('+').toLowerCase()
  const parts = raw.split(/[+,]+/).map((x) => x.trim()).filter(Boolean)
  if (!parts.length) return { steps: [], error: '' }
  if (parts.length > MAX_CHAIN) return { steps: [], error: `Use at most ${MAX_CHAIN} effects together.` }
  const steps = []
  for (const part of parts) {
    const [nameRaw, valRaw] = part.split(':')
    const name = ALIASES[nameRaw] || nameRaw
    const def = EFFECTS[name]
    if (!def) return { steps: [], error: `Unknown effect: ${nameRaw}` }
    let value
    if (def.param) {
      value = Number(valRaw)
      if (!Number.isFinite(value) || value <= 0) return { steps: [], error: `${name} needs a number, for example ${name}:1.5` }
    } else {
      value = valRaw === undefined ? 3 : Number(valRaw)
      if (!Number.isFinite(value)) return { steps: [], error: `Strength must be a number from 1 to 5 (${name}:3)` }
      value = clamp(Math.round(value), 1, 5)
    }
    steps.push({ name, ...def.make(value) })
  }
  return { steps, error: '' }
}

export function buildFilters(steps) {
  const af = ['aresample=' + SR, ...steps.map((s) => s.af)].join(',')
  const speed = steps.reduce((a, s) => a * (s.speed || 1), 1)
  const reverse = steps.some((s) => s.reverse)
  return { af, speed, reverse }
}

const helpText = (p) =>
  [
    '⌘ *SOUND EFFECTS* ⌘', '',
    sec('USE'),
    `> ✦ Reply to a voice, song or video with ${p}fx <effect>`,
    `> ◈ ${p}fx bass:4        strength 1 to 5`,
    `> ◈ ${p}fx bass+echo     combine up to ${MAX_CHAIN}`, '',
    sec('EFFECTS'),
    ...Object.entries(EFFECTS).map(([k, v]) => `> ◈ *${k}* ${v.desc}`), '',
    hint(`Audio up to ${Math.round(MAX_AUDIO_SEC / 60)} min, video up to ${MAX_VIDEO_SEC}s`)
  ].join('\n')

// ───────────── ffmpeg ─────────────
let ffmpegBin
const getFfmpeg = async () => {
  if (ffmpegBin !== undefined) return ffmpegBin
  ffmpegBin = process.env.FFMPEG_PATH || (await ensureFFmpeg().catch(() => null)) || (fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : null)
  return ffmpegBin
}

const runFfmpeg = (bin, args, timeout = 150000) =>
  new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('Processing took too long.')) }, timeout)
    p.stderr.on('data', (d) => { if (err.length < 100000) err += d })
    p.on('error', (e) => { clearTimeout(timer); reject(e) })
    p.on('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve(err) : reject(Object.assign(new Error(err.trim().split('\n').pop() || `ffmpeg exit ${code}`), { stderr: err }))
    })
  })

/** Probes duration and streams with `ffmpeg -i` (no ffprobe needed). */
export async function probe(bin, file) {
  let text = ''
  try { await runFfmpeg(bin, ['-i', file], 30000) } catch (e) { text = e.stderr || '' }
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text)
  return {
    duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    hasVideo: /Stream #\d+:\d+.*Video:/.test(text) && !/Video: (mjpeg|png)\b.*attached pic/.test(text),
    hasAudio: /Stream #\d+:\d+.*Audio:/.test(text)
  }
}

async function withTemp(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fx-'))
  try { return await fn(dir) } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) }
}

/**
 * Applies the effects. kind: 'voice' (ogg opus), 'audio' (mp3) or 'video' (mp4).
 * Returns { buffer, kind }.
 */
export async function applyEffects(input, steps, { kind }) {
  const bin = await getFfmpeg()
  if (!bin) throw new Error('ffmpeg is not installed on this host.')
  const { af, speed, reverse } = buildFilters(steps)
  return withTemp(async (dir) => {
    const src = path.join(dir, 'in.bin')
    await fsp.writeFile(src, input)
    const info = await probe(bin, src)
    if (!info.hasAudio && !info.hasVideo) throw new Error('This file is not audio or video.')
    if (!info.hasAudio) throw new Error('This video has no sound to change.')
    const isVideo = kind === 'video' && info.hasVideo
    const limit = isVideo ? MAX_VIDEO_SEC : MAX_AUDIO_SEC
    if (info.duration && info.duration > limit) throw new Error(`Too long (${Math.round(info.duration)}s). Maximum is ${limit}s for ${isVideo ? 'videos' : 'audio'}.`)

    if (isVideo) {
      const out = path.join(dir, 'out.mp4')
      const vf = [reverse ? 'reverse' : '', speed !== 1 ? `setpts=PTS/${speed}` : ''].filter(Boolean).join(',')
      const args = ['-y', '-loglevel', 'error', '-i', src, '-af', af]
      if (vf) args.push('-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-pix_fmt', 'yuv420p')
      else args.push('-c:v', 'copy')
      args.push('-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out)
      await runFfmpeg(bin, args)
      return { buffer: await fsp.readFile(out), kind: 'video' }
    }

    const ext = kind === 'voice' ? 'ogg' : 'mp3'
    const out = path.join(dir, `out.${ext}`)
    const args = ['-y', '-loglevel', 'error', '-i', src, '-vn', '-af', af]
    if (kind === 'voice') args.push('-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-ar', '48000')
    else args.push('-c:a', 'libmp3lame', '-b:a', '160k')
    args.push(out)
    await runFfmpeg(bin, args)
    return { buffer: await fsp.readFile(out), kind: kind === 'voice' ? 'voice' : 'audio' }
  })
}

// ───────────── finding the media ─────────────
const findKey = (obj, key, depth = 0) => {
  if (!obj || typeof obj !== 'object' || depth > 5) return null
  if (obj[key]) return obj[key]
  for (const v of Object.values(obj)) {
    const r = findKey(v, key, depth + 1)
    if (r) return r
  }
  return null
}

const MEDIA = new Set(['audioMessage', 'videoMessage', 'documentMessage'])

/** Returns { target, mtype, isPtt } for the message carrying the media, or null. */
export function locateMedia(m) {
  const candidates = [m, m.quoted].filter(Boolean)
  for (const c of candidates) {
    if (!MEDIA.has(c.mtype) || typeof c.download !== 'function') continue
    const msg = c.message || c.raw?.message || null
    const audio = msg ? findKey(msg, 'audioMessage') : null
    return { target: c, mtype: c.mtype, isPtt: Boolean(audio?.ptt) }
  }
  return null
}

// ───────────── handler ─────────────
const handler = async (m, ctx = {}) => {
  const conn = ctx.conn
  const prefix = ctx.usedPrefix || '.'
  const quoted = m.raw || m
  const reply = (text) => conn.sendMessage(m.chat, { text }, { quoted })
  const react = async (e) => { try { await m.react?.(e) } catch {} }

  const args = Array.isArray(ctx.args) ? ctx.args.map(String) : []
  if (!args.length || ['help', 'list'].includes(args[0].toLowerCase())) return reply(helpText(prefix))

  const { steps, error } = parseEffects(args)
  if (error) return reply(errMsg(error) + `\n${hint(`${prefix}fx shows the list`)}`)

  const found = locateMedia(m)
  if (!found) return reply(warnMsg('Reply to a voice, song or video') + `\n> ◈ Example: reply to a voice note with ${prefix}fx bass`)

  const key = `${m.chat}:${String(m.sender || '').split('@')[0]}`
  if (busy.has(key)) return reply(warnMsg('Still working') + '\n> ◈ Wait for the previous effect.')
  busy.add(key)

  try {
    await react('⏳')
    const wait = await reply(busyMsg('Applying') + `\n> ◈ ${steps.map((s) => s.name).join(' + ')}`)

    const input = await found.target.download()
    if (!input || !input.length) throw new Error('Could not download the media.')
    if (input.length > MAX_BYTES) throw new Error(`File too large (max ${Math.round(MAX_BYTES / 1048576)} MB).`)

    const kind = found.mtype === 'videoMessage' ? 'video' : found.isPtt ? 'voice' : found.mtype === 'documentMessage' ? 'audio' : 'audio'
    const out = await applyEffects(input, steps, { kind })

    const label = `⌘ *FX* ⌘\n> ✦ ${steps.map((s) => s.name).join(' + ')}`
    if (out.kind === 'voice') await conn.sendMessage(m.chat, { audio: out.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted })
    else if (out.kind === 'audio') await conn.sendMessage(m.chat, { audio: out.buffer, mimetype: 'audio/mpeg', ptt: false }, { quoted })
    else await conn.sendMessage(m.chat, { video: out.buffer, mimetype: 'video/mp4', caption: label }, { quoted })
    try { if (wait?.key) await conn.sendMessage(m.chat, { delete: wait.key }) } catch {}
    await react('✅')
  } catch (err) {
    console.error('[FX ERROR]', err?.message)
    await react('❌')
    const msg = String(err?.message || err).replace(/\s+/g, ' ').slice(0, 200)
    return reply(errMsg('Effect failed') + `\n> ◈ ${msg}`)
  } finally {
    busy.delete(key)
  }
}

handler.help = ['fx <effect>[:1-5][+effect]']
handler.tags = ['tools', 'audio']
handler.command = ['fx', 'effect', 'audiofx']
handler.description = 'Sound effects for voice, songs and videos'
handler.cooldown = 4000

export default handler
