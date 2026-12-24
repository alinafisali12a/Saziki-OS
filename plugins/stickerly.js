import { searchStickerly, getStickerPack } from '../lib/stickerly-api.js'
import logger from '../lib/print.js'

const STICKERLY_URL = /https?:\/\/(?:www\.)?sticker\.ly\/s\/([A-Za-z0-9]+)/i
const MAX_RESULTS = 10
const MAX_PER_PACK = 60
const FALLBACK_MAX_STICKERS = 30
const processingLock = new Set()

function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

function bar(step, total) {
    const filled = Math.round((step / total) * 10)
    return '▰'.repeat(filled) + '▱'.repeat(10 - filled) + ' ' + Math.round((step / total) * 100) + '%'
}

function statusCard(icon, title, lines, hint) {
    let out = '〘 ' + icon + ' 〙 *' + title + '*\n\n'
    for (let i = 0; i < lines.length; i++) out += '> ✦ *' + lines[i][0] + ':* ' + lines[i][1] + '\n'
    if (hint) out += '\n▷ _' + hint + '_'
    return out
}

async function editStatus(conn, chat, sent, text) {
    try {
        if (sent && sent.key) {
            await conn.sendMessage(chat, { text: text, edit: sent.key })
            return
        }
    } catch (err) {}
}

async function sendPackFallback(conn, m, chunk) {
    const limited = chunk.slice(0, FALLBACK_MAX_STICKERS)
    for (let i = 0; i < limited.length; i++) {
        try {
            await conn.sendMessage(m.chat, { sticker: { url: limited[i].url } }, { quoted: m.raw })
        } catch (err) {
            logger.error('[Stickerly] Fallback sticker failed: ' + err.message)
        }
        await sleep(700)
    }
}

async function downloadPack(m, conn, packId) {
    if (processingLock.has(m.sender)) {
        return m.reply(statusCard('⚠', 'BUSY', [['Status', 'Another request is still running']], 'Please wait until it finishes'))
    }
    processingLock.add(m.sender)

    let sent = null
    try {
        sent = await m.reply(statusCard('⏳', 'STICKERLY', [
            ['Stage', 'Fetching pack info'],
            ['Progress', bar(1, 4)]
        ]))

        const data = await getStickerPack(packId)
        const pack = data && data.pack
        const stickers = pack && Array.isArray(pack.stickers) ? pack.stickers : []
        if (!stickers.length) throw new Error('This sticker pack is empty.')

        const totalPacks = Math.ceil(stickers.length / MAX_PER_PACK)

        await editStatus(conn, m.chat, sent, statusCard('⏳', 'STICKERLY', [
            ['Pack', pack.name || 'Unknown'],
            ['Stickers', String(stickers.length)],
            ['Stage', 'Preparing upload'],
            ['Progress', bar(2, 4)]
        ]))

        for (let i = 0; i < totalPacks; i++) {
            const chunk = stickers.slice(i * MAX_PER_PACK, (i + 1) * MAX_PER_PACK)
            const packName = totalPacks > 1
                ? (pack.name || 'Pack') + ' (' + (i + 1) + '/' + totalPacks + ')'
                : (pack.name || 'Pack')

            if (typeof conn.sendStickerPack === 'function') {
                await conn.sendStickerPack(m.chat, {
                    cover: pack.trayImage ? { url: pack.trayImage } : undefined,
                    stickers: chunk.map(function (s) { return { url: s.url, isAnimated: s.isAnimated } }),
                    name: packName,
                    publisher: pack.author || '',
                    description: ''
                }, m.raw)
            } else {
                await sendPackFallback(conn, m, chunk)
            }

            await editStatus(conn, m.chat, sent, statusCard('⏳', 'STICKERLY', [
                ['Pack', packName],
                ['Stage', 'Uploading ' + (i + 1) + '/' + totalPacks],
                ['Progress', bar(3, 4)]
            ]))

            if (i < totalPacks - 1) await sleep(1500)
        }

        await editStatus(conn, m.chat, sent, statusCard('✓', 'DELIVERED', [
            ['Pack', pack.name || 'Unknown'],
            ['Stickers', String(stickers.length)],
            ['Progress', bar(4, 4)]
        ], 'Tap the pack to add it to WhatsApp'))
    } catch (err) {
        logger.error('[Stickerly] Error: ' + err.message)
        const failCard = statusCard('✕', 'FAILED', [['Reason', err.message]], 'Try again or use another pack')
        if (sent && sent.key) await editStatus(conn, m.chat, sent, failCard)
        else await m.reply(failCard)
    } finally {
        processingLock.delete(m.sender)
    }
}

async function searchPacks(m, conn, text, usedPrefix, command) {
    if (processingLock.has(m.sender)) {
        return m.reply(statusCard('⚠', 'BUSY', [['Status', 'Another request is still running']], 'Please wait until it finishes'))
    }
    processingLock.add(m.sender)

    try {
        await m.react('🔎')
        const data = await searchStickerly(text, { limit: MAX_RESULTS })
        const result = data && Array.isArray(data.result) ? data.result : []
        if (!data || !data.total || result.length === 0) throw new Error('No stickers found for "' + text + '".')

        const rows = result.map(function (pack, i) {
            const authorName = pack.author && pack.author.name ? 'by ' + pack.author.name : ''
            return {
                header: (String(i + 1) + '. ' + pack.name).slice(0, 60),
                title: (pack.stickersCount + ' stickers').slice(0, 72),
                description: authorName ? authorName.slice(0, 72) : undefined,
                // the row id is a normal command, so tapping it runs the link branch
                id: usedPrefix + command + ' ' + pack.shareUrl
            }
        })

        const body = '⌘ *𝗦𝗧𝗜𝗖𝗞𝗘𝗥𝗟𝗬 𝗦𝗘𝗔𝗥𝗖𝗛* ⌘\n\n' +
            '✦ *𝗥𝗘𝗦𝗨𝗟𝗧𝗦*\n' +
            '> ✦ *Query:* ' + text + '\n' +
            '> ◈ *Found:* ' + result.length + ' packs\n\n' +
            '▷ _Select a pack from the list below_'

        await conn.sendButton(m.chat, {
            text: body,
            footer: 'Saziki Bot',
            nativeFlow: [{ text: 'Select Pack', sections: [{ title: 'Results', rows: rows }] }]
        }, m.raw)
        await m.react('✅')
    } catch (err) {
        logger.error('[Stickerly] Search error: ' + err.message)
        await m.react('❌')
        await m.reply(statusCard('✕', 'SEARCH FAILED', [['Reason', err.message]], 'Try a different keyword'))
    } finally {
        processingLock.delete(m.sender)
    }
}

let handler = async (m, { conn, text, usedPrefix, command }) => {
    const input = (text || '').trim()

    // Direct link branch
    const urlMatch = input.match(STICKERLY_URL)
    if (urlMatch) return downloadPack(m, conn, urlMatch[1])

    // Search branch
    if (!input) {
        return m.reply(
            '⌘ *𝗦𝗧𝗜𝗖𝗞𝗘𝗥𝗟𝗬* ⌘\n\n' +
            '✦ *𝗨𝗦𝗔𝗚𝗘*\n' +
            '> ✦ *Search:* ' + usedPrefix + command + ' patrick\n' +
            '> ◈ *Link:* ' + usedPrefix + command + ' https://sticker.ly/s/XXXX\n\n' +
            '▷ _Enter a keyword or a Sticker.ly pack link_'
        )
    }

    return searchPacks(m, conn, input, usedPrefix, command)
}

handler.help = ['stickerly <keyword/link>']
handler.tags = ['sticker']
handler.command = ['stickerly']
handler.cooldown = 5000

export default handler