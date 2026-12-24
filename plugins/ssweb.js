import dns from 'node:dns/promises'
import fs from 'node:fs'
import net from 'node:net'
import logger from '../lib/print.js'

const SETTINGS = {
  navTimeoutMs: 30_000,
  totalTimeoutMs: 60_000,
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
  mobileUA: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  maxFullHeight: 6000,
  onlineFallback: true
}

const FLAGS = new Set(['mobile', 'desktop', 'full', 'dark'])
const BROWSER_PATHS = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable'
].filter(Boolean)

const busy = new Set()

// ───────────── safety: refuse private / local targets ─────────────
const isPrivateIp = (ip) => {
  let v = String(ip).toLowerCase()
  if (v.startsWith('::ffff:') && net.isIPv4(v.slice(7))) v = v.slice(7)
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  if (net.isIPv6(v)) {
    return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')
  }
  return true
}

const assertPublicHost = async (hostname) => {
  const host = String(hostname || '').replace(/^\[|\]$/g, '')
  const blocked = new Error('That address points to a private or local network and is blocked.')
  if (!host) throw blocked
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw blocked
    return
  }
  if (/^localhost$|\.(local|localhost|internal|lan|home)$/i.test(host)) throw blocked
  let records = []
  try {
    records = await dns.lookup(host, { all: true })
  } catch {
    throw new Error('The website could not be found (DNS lookup failed).')
  }
  if (!records.length || records.some((r) => isPrivateIp(r.address))) throw blocked
}

const parseTarget = (raw) => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new Error('Only http and https addresses are supported.')
  }
  const input = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  const url = new URL(input)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https addresses are supported.')
  if (!net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && !url.hostname.includes('.')) {
    throw new Error('Please send a full website address, for example example.com')
  }
  return url
}

// ───────────── browser ─────────────
const loadPuppeteer = async () => {
  for (const name of ['puppeteer-core', 'puppeteer']) {
    try {
      const mod = await import(name)
      return mod.default || mod
    } catch {}
  }
  return null
}

const findBrowserPath = (puppeteer) => {
  for (const p of BROWSER_PATHS) if (fs.existsSync(p)) return p
  try {
    const p = puppeteer?.executablePath?.()
    if (p && fs.existsSync(p)) return p
  } catch {}
  return null
}

const capture = async (url, opts) => {
  const puppeteer = await loadPuppeteer()
  const executablePath = findBrowserPath(puppeteer)
  if (!puppeteer || !executablePath) return null

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote', '--mute-audio']
  })
  try {
    const page = await browser.newPage()
    page.setDefaultNavigationTimeout(SETTINGS.navTimeoutMs)
    page.on('dialog', (d) => d.dismiss().catch(() => {}))

    // every sub-request (redirects, scripts, images, iframes) must also be public
    await page.setRequestInterception(true)
    page.on('request', (req) => {
      let u
      try { u = new URL(req.url()) } catch { return req.abort().catch(() => {}) }
      if (!['http:', 'https:'].includes(u.protocol)) return req.continue().catch(() => {})
      assertPublicHost(u.hostname)
        .then(() => req.continue().catch(() => {}))
        .catch(() => req.abort().catch(() => {}))
    })

    const size = opts.mobile ? SETTINGS.mobile : SETTINGS.desktop
    await page.setViewport({ width: size.width, height: size.height, deviceScaleFactor: 1, isMobile: !!opts.mobile, hasTouch: !!opts.mobile })
    if (opts.mobile) await page.setUserAgent(SETTINGS.mobileUA)
    if (opts.dark) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])

    try {
      await page.goto(url.href, { waitUntil: 'networkidle2', timeout: SETTINGS.navTimeoutMs })
    } catch (err) {
      // slow sites that never go idle: keep what has loaded so far
      if (err?.name !== 'TimeoutError') throw err
    }
    await new Promise((r) => setTimeout(r, 1200))

    const title = (await page.title().catch(() => '')) || url.hostname
    let shot
    if (opts.full) {
      const height = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => size.height)
      if (height > SETTINGS.maxFullHeight) {
        shot = await page.screenshot({
          type: 'png',
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: size.width, height: SETTINGS.maxFullHeight, scale: 1 }
        })
      } else {
        shot = await page.screenshot({ type: 'png', fullPage: true })
      }
    } else {
      shot = await page.screenshot({ type: 'png' })
    }
    return { image: Buffer.from(shot), title }
  } finally {
    await browser.close().catch(() => {})
  }
}

// ───────────── online fallback (no browser on the server) ─────────────
const fallbackCapture = async (url, opts) => {
  const size = opts.mobile ? SETTINGS.mobile : SETTINGS.desktop
  const api = `https://image.thum.io/get/width/${size.width}/crop/${size.height}/${opts.full ? 'fullpage/' : ''}${url.href}`
  const res = await fetch(api, { signal: AbortSignal.timeout(45_000) })
  if (!res.ok) throw new Error(`the online screenshot service answered HTTP ${res.status}`)
  if (!(res.headers.get('content-type') || '').startsWith('image/')) throw new Error('the online screenshot service did not return an image')
  return { image: Buffer.from(await res.arrayBuffer()), title: url.hostname, engine: 'online service' }
}

const friendly = (err) => {
  const msg = String(err?.message || err || '')
  if (/timeout|timed out/i.test(msg)) return 'The website took too long to answer.'
  if (/net::ERR_NAME_NOT_RESOLVED|ENOTFOUND/i.test(msg)) return 'The website could not be found.'
  if (/net::ERR_/i.test(msg)) return `The browser could not open the website (${msg.match(/net::ERR_[A-Z_]+/i)?.[0] || 'network error'}).`
  return msg.slice(0, 200) || 'Unknown error.'
}

let handler = async (m, ctx) => {
  const { conn, usedPrefix = '.', command = 'ssweb' } = ctx
  const parts = Array.isArray(ctx.args) && ctx.args.length
    ? ctx.args.map(String)
    : String(ctx.text || '').trim().split(/\s+/).slice(1)
  const flags = new Set(parts.map((p) => p.toLowerCase()).filter((p) => FLAGS.has(p)))
  const raw = parts.find((p) => !FLAGS.has(p.toLowerCase()))

  if (!raw) {
    return m.reply(
      `📸 *Website screenshot*\n\n` +
      `${usedPrefix}${command} example.com\n` +
      `${usedPrefix}${command} example.com mobile\n` +
      `${usedPrefix}${command} example.com full\n` +
      `${usedPrefix}${command} example.com dark`
    )
  }

  let url
  try {
    url = parseTarget(raw)
    await assertPublicHost(url.hostname)
  } catch (err) {
    return m.reply(`❌ ${err.message}`)
  }

  if (busy.has(m.sender)) return m.reply('⏳ A screenshot is already running for you. Please wait.')
  busy.add(m.sender)

  const opts = { mobile: flags.has('mobile'), full: flags.has('full'), dark: flags.has('dark') }
  const status = await m.reply(`📸 Taking a screenshot of *${url.hostname}* ...`).catch(() => null)
  const statusKey = status?.key || null

  try {
    let result = await Promise.race([
      capture(url, opts),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), SETTINGS.totalTimeoutMs))
    ])
    let engine = 'browser'
    if (!result) {
      if (!SETTINGS.onlineFallback) throw new Error('no browser is installed on the server (set CHROME_PATH)')
      result = await fallbackCapture(url, opts)
      engine = result.engine || 'online service'
    }

    const caption =
      `🌐 ${result.title ? `*${String(result.title).slice(0, 120)}*\n` : ''}` +
      `${url.href}\n` +
      `${opts.mobile ? 'Mobile' : 'Desktop'}${opts.full ? ' · full page' : ''}${opts.dark ? ' · dark' : ''} · ${engine}`

    await conn.sendMessage(m.chat, { image: result.image, caption }, m.raw?.key ? { quoted: m.raw } : {})
    if (statusKey) await conn.sendMessage(m.chat, { delete: statusKey }).catch(() => {})
  } catch (err) {
    logger.warn(`[ssweb] ${url.hostname}: ${err?.message || err}`)
    const text = `❌ Screenshot failed: ${friendly(err)}`
    if (statusKey) await conn.sendMessage(m.chat, { text, edit: statusKey }).catch(() => m.reply(text))
    else await m.reply(text)
  } finally {
    busy.delete(m.sender)
  }
}

handler.help = ['ssweb <url>', 'ssweb <url> mobile', 'ssweb <url> full', 'ssweb <url> dark']
handler.tags = ['tools']
handler.command = ['ssweb']
handler.cooldown = 10_000

export { capture, parseTarget, isPrivateIp, assertPublicHost }
export default handler
