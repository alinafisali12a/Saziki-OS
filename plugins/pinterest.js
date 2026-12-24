/**
 * plugins/pinterest.js
 * Pinterest downloader: by search words (several results) or by link (pin / pin.it / board).
 *
 *   .pinterest <words>               search, sends 5 results   (aliases: .pin .pinsearch)
 *   .pinterest <words> count:8       1 to 10 results
 *   .pinterest <words> page:2        next batch of results
 *   .pinterest <words> hd            also send the originals as documents
 *   .pinterest <pin / pin.it link>   download that pin (photo, video or gif)
 *   .pinterest <board link>          first results of a board (count:N)
 *   .pinterest help
 *
 * How it works: Pinterest's public web JSON (no login) first, gallery-dl as a fallback.
 * Pinterest can block server IPs; the owner may put a Netscape cookies file at
 * database/pinterest-cookies.txt (used for the fallback) to improve reliability.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { ensureGalleryDl, galleryDlEnv } from '../lib/installer.js'

const BASE = 'https://www.pinterest.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const MAX_COUNT = 10
const DEFAULT_COUNT = 5
const MAX_BYTES = 40 * 1024 * 1024
const IMAGE_MAX_BYTES = 12 * 1024 * 1024
const COOKIES = path.join(process.cwd(), 'database', 'pinterest-cookies.txt')
const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg')

const okMsg = (t) => `〘 ✓ 〙 *${t}*`
const errMsg = (t) => `〘 ✕ 〙 *${t}*`
const warnMsg = (t) => `〘 ⚠ 〙 *${t}*`
const busyMsg = (t) => `〘 ⏳ 〙 *${t}*`
const hint = (t) => `▷ _${t}_`
const sec = (t) => `✦ *${t}*`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const busy = new Set()

const helpText = (p) =>
  [
    '⌘ *PINTEREST* ⌘', '',
    sec('SEARCH (several results)'),
    `> ✦ ${p}pinterest aesthetic wallpaper`,
    `> ◈ ${p}pinterest cats count:8`,
    `> ◈ ${p}pinterest cats page:2   (next results)`,
    `> ◈ ${p}pinterest cats hd       (also send originals)`, '',
    sec('LINK'),
    `> ✦ ${p}pinterest https://pin.it/xxxx`,
    `> ◈ ${p}pinterest https://www.pinterest.com/pin/123456/`,
    `> ◈ ${p}pinterest <board link> count:5`, '',
    hint('Photos, videos and gifs are supported. count: 1 to 10')
  ].join('\n')

// ───────────── request parsing (exported for tests) ─────────────
export function parseRequest(args) {
  const words = (Array.isArray(args) ? args : String(args || '').split(/\s+/)).map(String).filter(Boolean)
  const req = { query: [], url: '', count: DEFAULT_COUNT, page: 1, hd: false }
  for (const w of words) {
    let m
    if ((m = /^(?:count|n):(\d+)$/i.exec(w))) req.count = Math.min(MAX_COUNT, Math.max(1, Number(m[1])))
    else if ((m = /^page:(\d+)$/i.exec(w))) req.page = Math.min(5, Math.max(1, Number(m[1])))
    else if (/^(hd|original|file)$/i.test(w)) req.hd = true
    else if (/^https?:\/\//i.test(w) && !req.url) req.url = w.replace(/[)\]}.,;:!?'"]+$/, '')
    else req.query.push(w)
  }
  req.query = req.query.join(' ').trim().slice(0, 100)
  return req
}

const isPinterestHost = (h) => /(^|\.)pinterest\.[a-z.]{2,6}$/i.test(h) || /(^|\.)pin\.it$/i.test(h)

/** Classifies a link: { kind: 'pin'|'board'|'short'|null, id? } */
export function classifyUrl(raw) {
  let u
  try { u = new URL(raw) } catch { return { kind: null } }
  if (!isPinterestHost(u.hostname)) return { kind: null }
  if (/(^|\.)pin\.it$/i.test(u.hostname)) return { kind: 'short', url: u.href }
  const pin = /\/pin\/(?:[^/]*-)?(\d{6,25})/.exec(u.pathname)
  if (pin) return { kind: 'pin', id: pin[1], url: `${BASE}/pin/${pin[1]}/` }
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts.length >= 2 && !['search', 'ideas', 'today', 'topics', 'news_hub'].includes(parts[0])) return { kind: 'board', url: `${u.origin}${u.pathname}` }
  return { kind: null }
}

// ───────────── Pinterest web JSON ─────────────
async function http(url, { json = true, tries = 3, redirect = 'follow' } = {}) {
  for (let i = 1; ; i++) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 20000)
    try {
      const res = await fetch(url, {
        redirect,
        signal: ctl.signal,
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'en-US,en;q=0.9',
          Accept: json ? 'application/json, text/javascript, */*; q=0.01' : 'text/html,*/*',
          ...(json ? { 'X-Requested-With': 'XMLHttpRequest', 'X-Pinterest-AppState': 'active', 'X-Pinterest-PWS-Handler': 'www/index.js' } : {})
        }
      })
      if (res.status === 429 || res.status >= 500) {
        if (i < tries) { await sleep(1500 * i); continue }
      }
      if (redirect === 'manual' && res.status >= 300 && res.status < 400) return { res, data: null }
      if (!res.ok) throw new Error(`Pinterest answered HTTP ${res.status}`)
      return { res, data: json ? await res.json() : await res.text() }
    } catch (err) {
      if (i >= tries || /HTTP \d+/.test(String(err.message))) throw err.name === 'AbortError' ? new Error('Pinterest took too long to answer.') : err
      await sleep(700 * i)
    } finally {
      clearTimeout(timer)
    }
  }
}

const resourceUrl = (resource, sourceUrl, options) =>
  `${BASE}/resource/${resource}/get/?${new URLSearchParams({ source_url: sourceUrl, data: JSON.stringify({ options, context: {} }) })}`

/** Turns one Pinterest pin object into a small media record (or null). Exported for tests. */
export function pinToMedia(pin) {
  if (!pin || typeof pin !== 'object' || !pin.id) return null
  const images = pin.images || {}
  const image = images.orig?.url || images['736x']?.url || images['564x']?.url || Object.values(images).find((x) => x?.url)?.url || ''
  let video = ''
  let hls = ''
  const list = pin.videos?.video_list || pin.story_pin_data?.pages?.[0]?.blocks?.find((b) => b.video)?.video?.video_list || {}
  let bestH = -1
  for (const v of Object.values(list)) {
    if (!v?.url) continue
    if (/\.m3u8(\?|$)/i.test(v.url)) { hls ||= v.url; continue }
    if ((v.height || 0) > bestH) { bestH = v.height || 0; video = v.url }
  }
  if (!image && !video && !hls) return null
  return {
    id: String(pin.id),
    title: String(pin.grid_title || pin.title || pin.description || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    image, video, hls,
    isGif: /\.gif(\?|$)/i.test(image),
    link: `${BASE}/pin/${pin.id}/`
  }
}

export async function searchPins(query, count, page) {
  let bookmark = ''
  let results = []
  for (let p = 1; p <= page; p++) {
    const options = { query, scope: 'pins', page_size: Math.max(count, 12), no_fetch_context_on_resource: false, ...(bookmark ? { bookmarks: [bookmark] } : {}) }
    const { data } = await http(resourceUrl('BaseSearchResource', `/search/pins/?q=${encodeURIComponent(query)}`, options))
    const rr = data?.resource_response
    results = (rr?.data?.results || []).filter((x) => x && x.id && (x.images || x.videos))
    bookmark = rr?.bookmark || ''
    if (!bookmark || bookmark === '-end-') {
      if (p < page) return []
      break
    }
  }
  const seen = new Set()
  const media = []
  for (const pin of results) {
    const m = pinToMedia(pin)
    if (m && !seen.has(m.id)) { seen.add(m.id); media.push(m) }
    if (media.length >= count) break
  }
  return media
}

export async function fetchPin(id) {
  const { data } = await http(resourceUrl('PinResource', `/pin/${id}/`, { id, field_set_key: 'detailed' }))
  return pinToMedia(data?.resource_response?.data)
}

async function resolveShort(url) {
  let cur = url
  for (let i = 0; i < 4; i++) {
    const { res } = await http(cur, { json: false, redirect: 'manual', tries: 2 })
    const loc = res.headers.get('location')
    if (!loc) return cur
    cur = new URL(loc, cur).href
    if (classifyUrl(cur).kind && classifyUrl(cur).kind !== 'short') return cur
  }
  return cur
}

// ───────────── gallery-dl fallback ─────────────
const execGallery = (bin, args, timeout = 90000) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 16 * 1024 * 1024, env: galleryDlEnv() }, (err, stdout, stderr) =>
      err ? reject(Object.assign(err, { stderr: String(stderr || '') })) : resolve(String(stdout))
    )
  })

/** URLs (images/videos) found by gallery-dl for a pinterest page or search. */
export async function galleryUrls(target, count) {
  const bin = process.env.GALLERY_DL_PATH || (await ensureGalleryDl())
  if (!bin) throw new Error('gallery-dl is not available')
  const args = ['-g', '--range', `1-${count}`, '--no-download']
  if (fs.existsSync(COOKIES)) args.push('--cookies', COOKIES)
  args.push(target)
  const out = await execGallery(bin, args)
  return out
    .split('\n')
    .map((l) => l.trim().replace(/^\|\s*/, ''))
    .filter((l) => /^https?:\/\//i.test(l))
    .slice(0, count)
    .map((url, i) => ({
      id: `g${i}`, title: '', image: /\.(mp4|webm|mov|m3u8)(\?|$)/i.test(url) ? '' : url,
      video: /\.(mp4|webm|mov)(\?|$)/i.test(url) ? url : '', hls: /\.m3u8(\?|$)/i.test(url) ? url : '',
      isGif: /\.gif(\?|$)/i.test(url), link: target
    }))
}

// ───────────── downloading and sending ─────────────
async function getBuffer(url) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 60000)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: `${BASE}/` }, signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) throw new Error('file too large')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_BYTES) throw new Error('file too large')
    return buf
  } finally {
    clearTimeout(timer)
  }
}

const runFfmpeg = (args, timeout = 90000) =>
  new Promise((resolve, reject) => {
    execFile(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { timeout }, (err, _o, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split('\n').pop())) : resolve()))
  })

async function withTemp(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pin-'))
  try { return await fn(dir) } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) }
}

/** HLS playlist -> mp4 buffer. */
const hlsToMp4 = (url) =>
  withTemp(async (dir) => {
    const out = path.join(dir, 'v.mp4')
    await runFfmpeg(['-i', url, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', out])
    return fsp.readFile(out)
  })

/** gif -> mp4 buffer (WhatsApp plays it as a gif). */
const gifToMp4 = (buf) =>
  withTemp(async (dir) => {
    const inp = path.join(dir, 'a.gif')
    const out = path.join(dir, 'a.mp4')
    await fsp.writeFile(inp, buf)
    await runFfmpeg(['-i', inp, '-movflags', '+faststart', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', out])
    return fsp.readFile(out)
  })

const extOf = (url, fallback) => (/\.(jpe?g|png|webp|gif|mp4)(\?|$)/i.exec(url || '')?.[1] || fallback).toLowerCase().replace('jpeg', 'jpg')
const mimeOfExt = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4' }

const captionOf = (it, i, total) => {
  const lines = [`⌘ *PINTEREST*${total > 1 ? ` ${i + 1}/${total}` : ''} ⌘`, '']
  if (it.title) lines.push(`> ✦ ${it.title}`)
  if (it.link && !String(it.id).startsWith('g')) lines.push(`> ◈ ${it.link}`)
  return lines.join('\n').trim()
}

async function sendItem(conn, m, quoted, it, i, total, hd) {
  const caption = captionOf(it, i, total)
  // video first
  if (it.video || it.hls) {
    let buf
    try { buf = it.video ? await getBuffer(it.video) : await hlsToMp4(it.hls) } catch (err) { if (!it.image) throw err }
    if (buf) {
      await conn.sendMessage(m.chat, { video: buf, caption, mimetype: 'video/mp4' }, { quoted })
      return
    }
  }
  const buf = await getBuffer(it.image)
  if (it.isGif) {
    try {
      await conn.sendMessage(m.chat, { video: await gifToMp4(buf), caption, gifPlayback: true, mimetype: 'video/mp4' }, { quoted })
      return
    } catch {}
  }
  const ext = extOf(it.image, 'jpg')
  if (buf.length <= IMAGE_MAX_BYTES && !it.isGif) await conn.sendMessage(m.chat, { image: buf, caption }, { quoted })
  if (hd || buf.length > IMAGE_MAX_BYTES || it.isGif) {
    await conn.sendMessage(m.chat, { document: buf, mimetype: mimeOfExt[ext] || 'image/jpeg', fileName: `pinterest-${it.id}.${ext}`, caption: buf.length > IMAGE_MAX_BYTES || it.isGif ? caption : 'Original file' }, { quoted })
  }
}

// ───────────── finding items ─────────────
export async function findItems(req) {
  if (req.url) {
    let info = classifyUrl(req.url)
    if (info.kind === 'short') {
      const final = await resolveShort(info.url)
      info = classifyUrl(final)
    }
    if (info.kind === 'pin') {
      try {
        const it = await fetchPin(info.id)
        if (it) return [it]
      } catch {}
      return galleryUrls(info.url, 1)
    }
    if (info.kind === 'board') return galleryUrls(info.url, req.count)
    throw new Error('This is not a Pinterest pin or board link.')
  }
  try {
    const items = await searchPins(req.query, req.count, req.page)
    if (items.length) return items
  } catch (err) {
    console.error('[PINTEREST] web search failed:', err?.message)
  }
  // fallback: gallery-dl search
  const n = req.count * req.page
  const all = await galleryUrls(`${BASE}/search/pins/?q=${encodeURIComponent(req.query)}`, n)
  return all.slice((req.page - 1) * req.count)
}

// ───────────── handler ─────────────
const handler = async (m, ctx = {}) => {
  const conn = ctx.conn
  const prefix = ctx.usedPrefix || '.'
  const quoted = m.raw || m
  const reply = (text) => conn.sendMessage(m.chat, { text }, { quoted })
  const react = async (e) => { try { await m.react?.(e) } catch {} }

  const args = Array.isArray(ctx.args) ? ctx.args : String(ctx.args || '').split(/\s+/)
  if (!args.filter(Boolean).length || String(args[0]).toLowerCase() === 'help') return reply(helpText(prefix))

  const req = parseRequest(args)
  if (!req.url && !req.query) {
    // allow replying to a message that contains a link
    const q = m.quoted?.text || m.quoted?.caption || ''
    const link = /https?:\/\/\S+/.exec(q)?.[0]
    if (link) req.url = link
    else return reply(helpText(prefix))
  }

  const key = `${m.chat}:${String(m.sender || '').split('@')[0]}`
  if (busy.has(key)) return reply(warnMsg('Still working') + '\n> ◈ Wait for the previous request.')
  busy.add(key)

  try {
    await react('⏳')
    const wait = await reply(busyMsg(req.url ? 'Reading the pin' : 'Searching Pinterest') + (req.query ? `\n> ◈ ${req.query}` : ''))

    let items
    try {
      items = await findItems(req)
    } catch (err) {
      await react('❌')
      return reply(errMsg('Could not get results') + `\n> ◈ ${String(err?.message || err).replace(/\s+/g, ' ').slice(0, 180)}\n${hint('Pinterest may be blocking the server. Try again later.')}`)
    }
    if (!items.length) {
      await react('❌')
      return reply(errMsg('No results') + `\n> ◈ Try other words${req.page > 1 ? ' or a lower page number' : ''}.`)
    }

    let sent = 0
    for (let i = 0; i < items.length; i++) {
      try {
        await sendItem(conn, m, quoted, items[i], i, items.length, req.hd)
        sent++
      } catch (err) {
        console.error('[PINTEREST] send failed:', err?.message)
      }
      if (i < items.length - 1) await sleep(600)
    }
    try { if (wait?.key) await conn.sendMessage(m.chat, { delete: wait.key }) } catch {}
    if (!sent) {
      await react('❌')
      return reply(errMsg('Could not download the files') + `\n${hint('Try again in a moment')}`)
    }
    if (!req.url && sent === items.length) await reply(hint(`${sent} result(s). More: ${prefix}pinterest ${req.query} page:${req.page + 1}`))
    await react('✅')
  } catch (err) {
    console.error('[PINTEREST ERROR]', err)
    await react('❌')
    return reply(errMsg('Pinterest failed') + `\n> ◈ ${String(err?.message || err).slice(0, 200)}`)
  } finally {
    busy.delete(key)
  }
}

handler.help = ['pinterest <words|link> [count:N] [page:N]']
handler.tags = ['downloader', 'search']
handler.command = ['pinterest', 'pin', 'pinsearch', 'pindl']
handler.description = 'Search and download from Pinterest'
handler.cooldown = 5000

export default handler
