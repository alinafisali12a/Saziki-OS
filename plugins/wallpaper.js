/**
 * plugins/wallpaper.js
 * 4K (and other sizes) wallpapers from Wallhaven's official API. Safe-for-work only, no API key.
 *
 *   .wallpaper                          random 4K wallpaper
 *   .wallpaper <words>                  search (English words work best): .wallpaper mountain lake
 *   .wallpaper cyberpunk city count:3   up to 5 images
 *   .wallpaper naruto anime 4k hd       anime category, send the full file as a document
 *   .wallpaper cars phone               portrait wallpapers for phones
 *   .wallpaper help
 *
 * Options (any order):
 *   size:     4k (default) | 8k | qhd | fhd | any
 *   category: anime | general | people | all (default all)
 *   sort:     random (default) | top | new | views | fav
 *   phone     portrait wallpapers (use with 4k for 2160x3840)
 *   hd        also send the original file as a document (no WhatsApp compression)
 *   count:N   1 to 5 images
 *
 * Env (optional): WALLPAPER_MAX_MB (default 25)
 */
const API = 'https://wallhaven.cc/api/v1/search'
const MAX_BYTES = Math.max(2, Number(process.env.WALLPAPER_MAX_MB) || 25) * 1024 * 1024
const IMAGE_MAX_BYTES = 12 * 1024 * 1024
const MAX_COUNT = 5

const SIZES = {
  '8k': [7680, 4320],
  '4k': [3840, 2160],
  qhd: [2560, 1440],
  '2k': [2560, 1440],
  fhd: [1920, 1080],
  hd: null,
  any: null
}
const CATEGORIES = { general: '100', anime: '010', people: '001', all: '111' }
const SORTS = { random: 'random', top: 'toplist', toplist: 'toplist', new: 'date_added', latest: 'date_added', views: 'views', fav: 'favorites', favorites: 'favorites' }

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
    '⌘ *WALLPAPER* ⌘', '',
    sec('USE'),
    `> ✦ ${p}wallpaper  → random 4K wallpaper`,
    `> ◈ ${p}wallpaper mountain lake`,
    `> ◈ ${p}wallpaper cyberpunk city count:3`,
    `> ◈ ${p}wallpaper naruto anime hd`,
    `> ◈ ${p}wallpaper cars phone 4k`, '',
    sec('OPTIONS'),
    '> ◈ *size:* 4k (default) • 8k • qhd • fhd • any',
    '> ◈ *category:* anime • general • people • all',
    '> ◈ *sort:* random • top • new • views • fav',
    '> ◈ *phone* portrait wallpapers',
    '> ◈ *hd* also sends the original file (no compression)',
    '> ◈ *count:N* from 1 to 5', '',
    hint('Search words work best in English. Source: wallhaven.cc (safe content only)')
  ].join('\n')

/** Turns the user's words into a search description. Exported for tests. */
export function parseRequest(args) {
  const words = (Array.isArray(args) ? args : String(args || '').split(/\s+/)).map(String).filter(Boolean)
  const req = { query: [], size: '4k', category: 'all', sort: 'random', phone: false, hd: false, count: 1 }
  for (const raw of words) {
    const w = raw.toLowerCase()
    let m
    if ((m = /^size:(\w+)$/.exec(w)) && m[1] in SIZES) req.size = m[1]
    else if ((m = /^(?:category|cat):(\w+)$/.exec(w)) && m[1] in CATEGORIES) req.category = m[1]
    else if ((m = /^sort:(\w+)$/.exec(w)) && m[1] in SORTS) req.sort = m[1]
    else if ((m = /^(?:count|n):(\d+)$/.exec(w))) req.count = Math.min(MAX_COUNT, Math.max(1, Number(m[1])))
    else if (w === 'phone' || w === 'mobile' || w === 'portrait') req.phone = true
    else if (w === 'hd' || w === 'original' || w === 'file') req.hd = true
    else if (w in SIZES && w !== 'hd') req.size = w
    else if (w === 'anime') req.category = 'anime'
    else req.query.push(raw)
  }
  req.query = req.query.join(' ').trim().slice(0, 100)
  return req
}

/** Builds the Wallhaven URL. Exported for tests. */
export function buildUrl(req, { size = req.size, page = 1, seed = '' } = {}) {
  const q = new URLSearchParams()
  if (req.query) q.set('q', req.query)
  q.set('categories', CATEGORIES[req.category])
  q.set('purity', '100') // safe content only
  q.set('sorting', SORTS[req.sort])
  if (req.sort === 'top') q.set('topRange', '1y')
  const dims = SIZES[size]
  if (dims) q.set('atleast', req.phone ? `${dims[1]}x${dims[0]}` : `${dims[0]}x${dims[1]}`)
  else if (req.phone) q.set('atleast', '1080x1920')
  if (req.phone) q.set('ratios', 'portrait')
  if (page > 1) q.set('page', String(page))
  if (seed) q.set('seed', seed)
  return `${API}?${q}`
}

async function getJson(url, tries = 3) {
  for (let i = 1; ; i++) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 20000)
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'SazikiBot/1.0' }, signal: ctl.signal })
      if (res.status === 429) {
        if (i < tries) { await sleep(Number(res.headers.get('retry-after') || 3) * 1000); continue }
        throw new Error('Wallhaven is rate limiting the bot (45 requests per minute). Try again in a minute.')
      }
      if (!res.ok) throw new Error(`Wallhaven answered HTTP ${res.status}`)
      return await res.json()
    } catch (err) {
      if (/rate limiting|HTTP \d+/.test(String(err.message)) || i >= tries) throw err.name === 'AbortError' ? new Error('Wallhaven took too long to answer.') : err
      await sleep(800 * i)
    } finally {
      clearTimeout(timer)
    }
  }
}

async function getBuffer(url) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 60000)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'SazikiBot/1.0' }, signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const len = Number(res.headers.get('content-length') || 0)
    if (len > MAX_BYTES) throw new Error('file too large')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_BYTES) throw new Error('file too large')
    return buf
  } finally {
    clearTimeout(timer)
  }
}

const pickRandom = (list, n) => {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a.slice(0, n)
}

/** Finds wallpapers; falls back to a lower resolution when nothing matches. */
export async function findWallpapers(req) {
  const order = [req.size, ...(req.size === '8k' ? ['4k'] : []), ...(['4k', '8k'].includes(req.size) ? ['qhd'] : req.size === 'qhd' || req.size === '2k' ? ['fhd'] : [])]
  for (const size of order) {
    const first = await getJson(buildUrl(req, { size }))
    let items = first?.data || []
    if (!items.length) continue
    // random order: jump to a random page when the query has many results
    const last = Math.min(Number(first?.meta?.last_page) || 1, 20)
    if (req.sort === 'random' && last > 1) {
      const page = 1 + Math.floor(Math.random() * last)
      if (page > 1) {
        try {
          const more = await getJson(buildUrl(req, { size, page, seed: first?.meta?.seed || '' }))
          if (more?.data?.length) items = more.data
        } catch {}
      }
    }
    return { items: pickRandom(items, req.count), usedSize: size, fellBack: size !== req.size }
  }
  return { items: [], usedSize: req.size, fellBack: false }
}

const mb = (n) => `${(Number(n || 0) / 1048576).toFixed(1)} MB`

const caption = (w, i, total) =>
  [
    `⌘ *WALLPAPER*${total > 1 ? ` ${i + 1}/${total}` : ''} ⌘`, '',
    `> ✦ *Resolution:* ${w.resolution}`,
    `> ✦ *Size:* ${mb(w.file_size)}`,
    `> ✦ *Category:* ${w.category}`,
    `> ✦ *Favorites:* ${w.favorites ?? 0}`,
    `> ✦ *Source:* ${w.url}`
  ].join('\n')

const extOf = (w) => (/\.png$/i.test(w.path || '') || w.file_type === 'image/png' ? 'png' : 'jpg')

const handler = async (m, ctx = {}) => {
  const conn = ctx.conn
  const prefix = ctx.usedPrefix || '.'
  const quoted = m.raw || m
  const reply = (text) => conn.sendMessage(m.chat, { text }, { quoted })
  const react = async (e) => { try { await m.react?.(e) } catch {} }

  const args = Array.isArray(ctx.args) ? ctx.args : String(ctx.args || '').split(/\s+/)
  if (String(args[0] || '').toLowerCase() === 'help') return reply(helpText(prefix))

  const key = `${m.chat}:${String(m.sender || '').split('@')[0]}`
  if (busy.has(key)) return reply(warnMsg('Still working') + '\n> ◈ Wait for the previous wallpaper.')
  busy.add(key)

  try {
    const req = parseRequest(args)
    await react('⏳')
    const wait = await reply(busyMsg('Searching wallpapers') + `\n> ◈ ${req.query || 'random'} • ${req.size.toUpperCase()}${req.phone ? ' • phone' : ''}`)

    const found = await findWallpapers(req)
    if (!found.items.length) {
      await react('❌')
      return reply(errMsg('No wallpapers found') + `\n> ◈ Try other words (English), or use *size:qhd* / *size:any*.`)
    }

    let sentCount = 0
    for (let i = 0; i < found.items.length; i++) {
      const w = found.items[i]
      try {
        let buf
        let sendAsFile = req.hd
        try {
          buf = await getBuffer(w.path)
        } catch {
          // original too big or failed: fall back to the large preview
          buf = await getBuffer(w.thumbs?.original || w.thumbs?.large)
          sendAsFile = false
        }
        const cap = caption(w, i, found.items.length) + (found.fellBack ? `\n\n${hint(`No ${req.size.toUpperCase()} match, showing ${found.usedSize.toUpperCase()}`)}` : '')
        if (buf.length <= IMAGE_MAX_BYTES) await conn.sendMessage(m.chat, { image: buf, caption: cap }, { quoted })
        else sendAsFile = true // too heavy for a normal image message
        if (sendAsFile) {
          await conn.sendMessage(
            m.chat,
            { document: buf, mimetype: extOf(w) === 'png' ? 'image/png' : 'image/jpeg', fileName: `wallpaper-${w.id}-${w.resolution}.${extOf(w)}`, caption: buf.length > IMAGE_MAX_BYTES ? cap : `Original file (${mb(buf.length)})` },
            { quoted }
          )
        }
        sentCount++
      } catch (err) {
        console.error('[WALLPAPER] send failed:', err?.message)
      }
      if (i < found.items.length - 1) await sleep(700)
    }

    try { if (wait?.key) await conn.sendMessage(m.chat, { delete: wait.key }) } catch {}
    if (!sentCount) {
      await react('❌')
      return reply(errMsg('Could not download the images') + `\n${hint('Try again in a moment')}`)
    }
    await react('✅')
  } catch (err) {
    console.error('[WALLPAPER ERROR]', err)
    await react('❌')
    return reply(errMsg('Wallpaper failed') + `\n> ◈ ${String(err?.message || err).slice(0, 200)}`)
  } finally {
    busy.delete(key)
  }
}

handler.help = ['wallpaper [words] [4k|phone|hd|count:N]']
handler.tags = ['tools', 'downloader']
handler.command = ['wallpaper', 'wall', 'wp4k']
handler.description = '4K wallpapers from Wallhaven'
handler.cooldown = 5000

export default handler
