import * as cheerio from 'cheerio'

const xnxxHeaders = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 17; SM-A155F Build/CP2A.260605.016) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.8103.50 Mobile Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://www.xnxx.com/'
}

function titleFromSlug(href) {
    try {
        const parts = href.split('/').filter(Boolean)
        const slug = parts[parts.length - 1] || ''
        const cleaned = slug.replace(/_-_.*$/, '').replace(/_/g, ' ').trim()
        return cleaned ? cleaned.replace(/\b\w/g, c => c.toUpperCase()) : 'Unknown'
    } catch {
        return 'Unknown'
    }
}

async function searchXnxx(query) {
    const cleanQuery = query.trim().replace(/^(xnxxsearch|xs)\s+/i, '')
    const encodedQuery = encodeURIComponent(cleanQuery)
    const url = `https://www.xnxx.com/search/${encodedQuery}`

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)

    try {
        const res = await fetch(url, {
            method: 'GET',
            headers: xnxxHeaders,
            signal: controller.signal
        })

        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`)
        }

        const html = await res.text()
        const $ = cheerio.load(html)
        const results = []

        const blocks = $('div.mozaique div.thumb-block, div.thumb-block, [id^="video_"]')

        blocks.each((_, el) => {
            const $el = $(el)
            const $link = $el.find('p.title a, .thumb-under p.title a, a[href*="/video-"]').first()
            const href = $link.attr('href')
            if (!href || !href.includes('/video')) return

            const rawTitle = ($link.attr('title') || $link.text() || '').trim()
            const title = rawTitle && rawTitle.toLowerCase() !== 'unknown' ? rawTitle : titleFromSlug(href)
            const link = href.startsWith('http') ? href : `https://www.xnxx.com${href}`

            if (!results.some(r => r.link === link)) {
                results.push({ title, link })
            }
        })

        return { results, htmlLen: html.length, pageTitle: $('title').text().trim() }
    } finally {
        clearTimeout(timer)
    }
}

async function editText(conn, m, sent, text) {
    if (sent?.key) {
        try {
            return await conn.sendMessage(m.chat, {
                text,
                edit: sent.key
            })
        } catch {}
    }
    return await conn.sendMessage(m.chat, { text }, { quoted: m.raw || m })
}

let handler = async (m, { conn, text, args, usedPrefix, command }) => {
    const rawInput = (Array.isArray(args) && args.length ? args.join(' ') : String(text || '')).trim()
    const query = rawInput.replace(/^(xnxxsearch|xs)\s+/i, '').trim()

    if (!query) {
        return await conn.sendMessage(m.chat, {
            text: `Please provide a search query.\nExample: *${usedPrefix + command} milf*`
        }, { quoted: m.raw || m })
    }

    const sent = await conn.sendMessage(m.chat, {
        text: `🔍 Searching for: *${query}*...`
    }, { quoted: m.raw || m })

    try {
        const { results, htmlLen, pageTitle } = await searchXnxx(query)

        if (!results.length) {
            const msg = `❌ No results found for: *${query}*\n_(Title: ${pageTitle || 'N/A'} | HTML: ${htmlLen}B)_`
            return await editText(conn, m, sent, msg)
        }

        const top = results.slice(0, 5)
        let textOut = `🎬 *Search results for (${query}):*\n\n`
        top.forEach((item, i) => {
            textOut += `*${i + 1}. ${item.title}*\n🔗 ${item.link}\n\n`
        })

        await editText(conn, m, sent, textOut.trim())

    } catch (err) {
        const reason = err?.name === 'AbortError' ? 'Request timeout' : err.message
        await editText(conn, m, sent, `❌ Search failed: ${reason}`)
    }
}

handler.help = ['xnxxsearch <query>']
handler.tags = ['search']
handler.command = ['xnxxsearch', 'xs']

export default handler
