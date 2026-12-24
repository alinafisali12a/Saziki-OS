import { extractUrl } from '../lib/downloader.js'
import {
  scrapePage,
  webSearch,
  wikiRead,
  readAndSummarize,
  summarizeText,
  formatSearch,
  formatPage
} from '../lib/scraper.js'

const usage = (prefix) => [
  '*Web / Scrape*',
  '',
  `${prefix}search <query>`,
  `${prefix}wiki <query>`,
  `${prefix}scrape <url>`,
  `${prefix}read <url>`,
  `${prefix}summarize <url|teks>`
].join('\n')

const pickUrl = (m, args, text) =>
  extractUrl(args.join(' ')) || extractUrl(text || '') || extractUrl(m.quoted?.text || '')

let handler = async (m, { command, args, text, usedPrefix }) => {
  const query = args.join(' ').trim() || String(text || '').trim()

  try {
    switch (command) {
      case 'search':
      case 'google':
      case 'gsearch': {
        if (!query) {
          await m.reply(`Contoh: ${usedPrefix}search baileys whatsapp`)
          return
        }
        await m.reply('Mencari...')
        const result = await webSearch(query)
        await m.reply(formatSearch(result))
        break
      }

      case 'wiki':
      case 'wikipedia': {
        if (!query) {
          await m.reply(`Contoh: ${usedPrefix}wiki javascript`)
          return
        }
        await m.reply('Membaca Wikipedia...')
        const article = await wikiRead(query)
        await m.reply(`*${article.title}*\n${article.url}\n\n${article.summary}`)
        break
      }

      case 'scrape':
      case 'web': {
        const url = pickUrl(m, args, text)
        if (!url) {
          await m.reply(`Contoh: ${usedPrefix}scrape https://example.com`)
          return
        }
        await m.reply('Mengambil halaman...')
        const page = await scrapePage(url)
        const extra = page.links?.slice(0, 5).map((item, i) => `${i + 1}. ${item.text || item.href}`).join('\n')
        await m.reply([formatPage(page), extra ? `\n*Link:*\n${extra}` : null].filter(Boolean).join('\n'))
        break
      }

      case 'read':
      case 'fetchweb': {
        const url = pickUrl(m, args, text)
        if (!url) {
          await m.reply(`Contoh: ${usedPrefix}read https://example.com`)
          return
        }
        await m.reply('Membaca halaman...')
        const page = await readAndSummarize(url)
        await m.reply(formatPage(page, { summary: true }))
        break
      }

      case 'summarize':
      case 'ringkas': {
        const url = pickUrl(m, args, text)
        if (url) {
          await m.reply('Meringkas halaman...')
          const page = await readAndSummarize(url)
          await m.reply(`*Ringkasan*\n${page.title}\n${page.url}\n\n${page.summary}`)
          return
        }
        const body = query || m.quoted?.text || ''
        if (!body) {
          await m.reply(`Contoh: ${usedPrefix}summarize <url atau teks>`)
          return
        }
        await m.reply(`*Ringkasan*\n\n${summarizeText(body, 6)}`)
        break
      }

      default:
        await m.reply(usage(usedPrefix))
    }
  } catch (err) {
    await m.reply(`Scrape gagal.\n${err.message}`)
  }
}

handler.help = ['search', 'wiki', 'scrape', 'read', 'summarize']
handler.tags = ['tools']
handler.command = [
  'search',
  'google',
  'gsearch',
  'wiki',
  'wikipedia',
  'scrape',
  'web',
  'read',
  'fetchweb',
  'summarize',
  'ringkas'
]
handler.cooldown = 5000
handler.description = 'Pencarian web, scrape halaman, dan ringkasan tanpa API key'

export default handler
