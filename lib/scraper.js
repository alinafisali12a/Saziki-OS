import { fetchHtml, fetchText, stripTags, USER_AGENT } from './html.js'
import logger from './print.js'

const STOP = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'are', 'was', 'were',
  'yang', 'dan', 'atau', 'untuk', 'dengan', 'pada', 'dari', 'adalah', 'ini', 'itu',
  'a', 'an', 'of', 'to', 'in', 'on', 'at', 'by', 'as', 'is', 'be', 'or'
])

const clamp = (text, max = 3500) => {
  const value = String(text || '').trim()
  if (value.length <= max) return value
  return `${value.slice(0, max - 16).trim()}...`
}

export const scrapePage = async (url) => {
  const page = await fetchHtml(url, { timeout: 20000 })
  const links = (page.links || [])
    .filter((item) => item.href && !item.href.startsWith('javascript:'))
    .slice(0, 12)
  return {
    url: page.url,
    title: page.meta.title || 'Untitled',
    description: page.meta.description || '',
    site: page.meta.site || '',
    image: page.meta.image || '',
    text: clamp(page.text, 8000),
    links
  }
}

const parseDuckLinks = (html) => {
  const results = []
  const blocks = String(html).split(/<a[^>]*class="[^"]*result/i)
  if (blocks.length > 1) {
    for (const block of blocks.slice(1)) {
      const href = (block.match(/href="([^"]+)"/i) || [])[1]
      const title = stripTags((block.match(/>([\s\S]*?)<\/a>/i) || [])[1] || '')
      const snippet = stripTags((block.match(/result__snippet[^>]*>([\s\S]*?)<\//i) || [])[1] || '')
      if (href && title) results.push({ title, url: href, snippet })
    }
  }
  if (!results.length) {
    const tags = String(html).match(/<a\b[^>]*href="[^"]+"[^>]*>[\s\S]*?<\/a>/gi) || []
    for (const tag of tags) {
      const href = (tag.match(/href="([^"]+)"/i) || [])[1]
      if (!href || href.startsWith('/') || href.includes('duckduckgo.com')) continue
      const title = stripTags(tag)
      if (!title || title.length < 4) continue
      results.push({ title, url: href, snippet: '' })
    }
  }
  const seen = new Set()
  return results.filter((item) => {
    if (!item.url || seen.has(item.url)) return false
    seen.add(item.url)
    return true
  }).slice(0, 8)
}

export const webSearch = async (query) => {
  const q = String(query || '').trim()
  if (!q) throw new Error('Query kosong.')
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`
  try {
    const result = await fetchText(url, {
      timeout: 20000,
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://html.duckduckgo.com/'
      }
    })
    const items = parseDuckLinks(result.text, result.url)
    if (items.length) return { query: q, engine: 'duckduckgo', items }
  } catch (err) {
    logger.warn(`DuckDuckGo search failed: ${err.message}`)
  }

  const wiki = await wikiSearch(q)
  if (wiki.items?.length) return { query: q, engine: 'wikipedia', items: wiki.items }
  throw new Error('Pencarian web gagal. Situs pencarian memblokir permintaan atau berubah layout.')
}

export const wikiSearch = async (query) => {
  const q = String(query || '').trim()
  if (!q) throw new Error('Query kosong.')
  const searchUrl = `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}&title=Special:Search&fulltext=1`
  const page = await fetchHtml(searchUrl, { timeout: 20000 })
  const html = page.buffer.toString('utf8')
  const items = []
  const re = /<a\s+href="(\/wiki\/[^":]+)"[^>]*title="([^"]+)"/gi
  let match
  while ((match = re.exec(html))) {
    const href = `https://en.wikipedia.org${match[1]}`
    const title = match[2]
    if (title.startsWith('Special:') || items.some((item) => item.url === href)) continue
    items.push({ title, url: href, snippet: '' })
    if (items.length >= 6) break
  }
  if (!items.length && page.meta.title && !/Search results/i.test(page.meta.title)) {
    items.push({
      title: page.meta.title.replace(/ - Wikipedia.*/, ''),
      url: page.url,
      snippet: page.meta.description || ''
    })
  }
  return { query: q, engine: 'wikipedia', items }
}

export const wikiRead = async (query) => {
  const found = await wikiSearch(query)
  const first = found.items[0]
  if (!first) throw new Error('Artikel Wikipedia tidak ditemukan.')
  const page = await scrapePage(first.url)
  return {
    title: page.title,
    url: page.url,
    summary: summarizeText(page.text, 6),
    text: clamp(page.text, 4000)
  }
}

const splitSentences = (text) =>
  String(text || '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 40)

export const summarizeText = (text, limit = 5) => {
  const sentences = splitSentences(text)
  if (!sentences.length) return clamp(text, 800)
  const freq = new Map()
  for (const sentence of sentences) {
    for (const word of sentence.toLowerCase().match(/[a-zA-Z\u00C0-\u024f]{3,}/g) || []) {
      if (STOP.has(word)) continue
      freq.set(word, (freq.get(word) || 0) + 1)
    }
  }
  const ranked = sentences
    .map((sentence, index) => {
      const words = sentence.toLowerCase().match(/[a-zA-Z\u00C0-\u024f]{3,}/g) || []
      const score = words.reduce((total, word) => total + (freq.get(word) || 0), 0) / (words.length || 1)
      return { sentence, index, score: score - index * 0.15 }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .sort((a, b) => a.index - b.index)
    .map((item) => item.sentence)
  return ranked.join(' ')
}

export const readAndSummarize = async (url) => {
  const page = await scrapePage(url)
  return {
    ...page,
    summary: summarizeText(page.text, 6)
  }
}

export const formatSearch = (result) => {
  const lines = [`*Hasil: ${result.query}*`, `Engine: ${result.engine}`, '']
  result.items.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.title}`)
    if (item.snippet) lines.push(item.snippet.slice(0, 180))
    lines.push(item.url)
    lines.push('')
  })
  return lines.join('\n').trim()
}

export const formatPage = (page, { summary = false } = {}) => {
  const body = summary ? summarizeText(page.text || page.summary, 6) : clamp(page.text, 2500)
  return [
    `*${page.title}*`,
    page.url,
    page.site ? `Situs: ${page.site}` : null,
    page.description ? `\n${page.description}` : null,
    '',
    body
  ].filter((item) => item !== null).join('\n')
}

export default {
  scrapePage,
  webSearch,
  wikiSearch,
  wikiRead,
  summarizeText,
  readAndSummarize,
  formatSearch,
  formatPage
}
