const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36'

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

export const decodeEntities = (value = '') =>
  String(value)
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, token) => {
      const key = String(token)
      if (key[0] === '#') {
        const code = key[1] === 'x' || key[1] === 'X' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10)
        if (Number.isFinite(code)) return String.fromCodePoint(code)
        return full
      }
      return ENTITIES[key.toLowerCase()] || full
    })

export const stripTags = (html = '') =>
  decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h1|h2|h3|h4|li|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  )

export const absUrl = (href, base) => {
  if (!href) return null
  try {
    return new URL(href, base).href
  } catch {
    return null
  }
}

const attr = (tag, name) => {
  const match = String(tag).match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
  return match ? decodeEntities(match[1] || match[2] || match[3] || '') : ''
}

export const extractMeta = (html = '', base = '') => {
  const meta = {}
  const tags = String(html).match(/<meta\b[^>]*>/gi) || []
  for (const tag of tags) {
    const key = (attr(tag, 'property') || attr(tag, 'name') || attr(tag, 'itemprop')).toLowerCase()
    const content = attr(tag, 'content')
    if (key && content && meta[key] == null) meta[key] = content
  }
  const titleMatch = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  meta.title = meta['og:title'] || meta['twitter:title'] || (titleMatch ? stripTags(titleMatch[1]) : '')
  meta.description = meta['og:description'] || meta.description || meta['twitter:description'] || ''
  meta.image = absUrl(meta['og:image'] || meta['twitter:image'] || '', base)
  meta.video = absUrl(meta['og:video'] || meta['og:video:url'] || meta['og:video:secure_url'] || '', base)
  meta.url = absUrl(meta['og:url'] || '', base)
  meta.site = meta['og:site_name'] || ''
  meta.type = meta['og:type'] || ''
  return meta
}

export const extractLinks = (html = '', base = '') => {
  const links = []
  const seen = new Set()
  const tags = String(html).match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || []
  for (const tag of tags) {
    const href = absUrl(attr(tag, 'href'), base)
    if (!href || seen.has(href)) continue
    seen.add(href)
    links.push({ href, text: stripTags(tag).slice(0, 200) })
  }
  return links
}

export const extractJson = (html = '', marker) => {
  const source = String(html)
  if (marker) {
    const idx = source.indexOf(marker)
    if (idx === -1) return null
    const from = source.indexOf('{', idx)
    if (from === -1) return null
    return parseBalancedJson(source, from)
  }
  return null
}

export const parseBalancedJson = (source, start) => {
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

export const extractJsonLd = (html = '') => {
  const blocks = []
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match
  while ((match = re.exec(html))) {
    try {
      const parsed = JSON.parse(match[1])
      if (Array.isArray(parsed)) blocks.push(...parsed.filter((item) => item && typeof item === 'object'))
      else if (parsed && typeof parsed === 'object') blocks.push(parsed)
    } catch {
      // skip invalid json-ld
    }
  }
  return blocks
}

export const fetchText = async (url, options = {}) => {
  const timeout = options.timeout || 20000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': options.userAgent || DEFAULT_UA,
        Accept: options.accept || 'text/html,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
        ...(options.headers || {})
      },
      body: options.body
    })
    if (!response.ok && options.requireOk !== false) {
      throw new Error(`HTTP ${response.status} from ${url}`)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    const max = options.maxBytes || 5 * 1024 * 1024
    if (buffer.length > max) throw new Error('Response too large')
    const text = buffer.toString(options.encoding || 'utf8')
    return {
      ok: response.ok,
      status: response.status,
      url: response.url,
      headers: response.headers,
      text,
      buffer
    }
  } finally {
    clearTimeout(timer)
  }
}

export const fetchHtml = async (url, options = {}) => {
  const result = await fetchText(url, options)
  return {
    ...result,
    meta: extractMeta(result.text, result.url),
    links: extractLinks(result.text, result.url),
    text: stripTags(result.text)
  }
}

export const USER_AGENT = DEFAULT_UA

export default {
  decodeEntities,
  stripTags,
  absUrl,
  extractMeta,
  extractLinks,
  extractJson,
  extractJsonLd,
  parseBalancedJson,
  fetchText,
  fetchHtml,
  USER_AGENT
}
