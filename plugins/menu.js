import fs from 'node:fs'
import {
  buildCatalog,
  categorySections,
  findCategory,
  formatCategory,
  formatAllCategories,
  totalCommands,
  toBoldSans
} from '../lib/plugins.js'
import logger from '../lib/print.js'

// ✦ 𝗦𝗘𝗧𝗧𝗜𝗡𝗚𝗦 & 𝗖𝗢𝗡𝗙𝗜𝗚𝗨𝗥𝗔𝗧𝗜𝗢𝗡 ✦
const BOT_NAME = 'Saziki Bot Os'
const DEVELOPER = 'ALI NAFIS'
const MENU_IMAGE = ''
const DOC_LABEL = `༺ ${BOT_NAME} ༻`
const DOC_MIME = 'image/webp'
const DOC_FAKE_SIZE_TB = 666
const QUOTE_CONTACT = true
const CHANNEL_URL = 'https://whatsapp.com/channel/0029VbB8fdr4inolWgXQ8l2a'
const WEBSITE_URL = 'https://www.instagram.com/a_moment.0s?gwpx=dTNxN2V2am1wNzVh'

// ✦ 𝗕𝗢𝗧 𝗣𝗥𝗢𝗙𝗜𝗟𝗘 𝗣𝗜𝗖𝗧𝗨𝗥𝗘 𝗖𝗔𝗖𝗛𝗘 (1 Hour) ✦
let pictureCache = { at: 0, buffer: null }
const LOCAL_PICTURES = ['assets/menu.jpg', 'assets/menu.png', 'media/menu.jpg', 'media/menu.png']

const stripDevice = (jid) => String(jid || '').replace(/:\d+@/, '@')

const fetchBuffer = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (!buffer.length) throw new Error('empty image')
  return buffer
}

const botPicture = async (conn) => {
  if (pictureCache.buffer && Date.now() - pictureCache.at < 3_600_000) return pictureCache.buffer
  const errors = []

  const jids = [...new Set([stripDevice(conn.user?.id), stripDevice(conn.user?.lid)].filter(Boolean))]
  for (const jid of jids) {
    for (const type of ['image', 'preview']) {
      try {
        const url =
          typeof conn.profilePictureUrl === 'function'
            ? await conn.profilePictureUrl(jid, type)
            : null
        if (!url) {
          errors.push(`no url (${type})`)
          continue
        }
        const buffer = await fetchBuffer(url)
        pictureCache = { at: Date.now(), buffer }
        return buffer
      } catch (err) {
        errors.push(`${jid.split('@')[0]}/${type}: ${err.message}`)
      }
    }
  }

  if (MENU_IMAGE) {
    try {
      const buffer = /^https?:\/\//i.test(MENU_IMAGE)
        ? await fetchBuffer(MENU_IMAGE)
        : fs.readFileSync(MENU_IMAGE)
      pictureCache = { at: Date.now(), buffer }
      return buffer
    } catch (err) {
      errors.push(`MENU_IMAGE: ${err.message}`)
    }
  }

  for (const file of LOCAL_PICTURES) {
    try {
      if (fs.existsSync(file)) {
        const buffer = fs.readFileSync(file)
        pictureCache = { at: Date.now(), buffer }
        return buffer
      }
    } catch {}
  }

  logger.warn(`[menu] no picture for the document header: ${errors.join(' | ') || 'nothing to try'}`)
  return null
}

// ✦ 𝗙𝗔𝗞𝗘 𝗤𝗨𝗢𝗧𝗘𝗗 𝗖𝗢𝗡𝗧𝗔𝗖𝗧 𝗕𝗨𝗕𝗕𝗟𝗘 ✦
const contactQuote = (conn, m) => {
  const jid = String(conn.user?.id || '').replace(/:\d+@/, '@')
  const number = jid.split('@')[0]
  if (!number) return null
  return {
    key: {
      remoteJid: m.chat,
      fromMe: false,
      id: `BAE5${Math.random().toString(16).slice(2, 10).toUpperCase()}`,
      participant: jid
    },
    message: {
      contactMessage: {
        displayName: BOT_NAME,
        vcard: `BEGIN:VCARD\nVERSION:3.0\nN:;${BOT_NAME};;;\nFN:${BOT_NAME}\nTEL;type=CELL;waid=${number}:+${number}\nEND:VCARD`
      }
    }
  }
}

const formatUptime = (sec) => {
  sec = Math.floor(sec)
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ')
}

const buildQuotaBar = (current, max, slots = 8) => {
  if (!Number.isFinite(current)) return '▰'.repeat(slots) + ' ∞'
  const ratio = max > 0 ? Math.min(1, Math.max(0, current / max)) : 0
  const filled = Math.round(ratio * slots)
  return '▰'.repeat(filled) + '▱'.repeat(slots - filled)
}

const cardText = (m, ctx, catalog) => {
  const prefix = ctx.usedPrefix || '.'
  const status = ctx.userStatus
  const tierLabel = status?.tier || (ctx.isOwner ? 'Owner' : 'Standard')
  const quotaText = status
    ? status.isUnlimited
      ? '∞ Unlimited'
      : `${status.limit} / ${status.maxDaily}`
    : ctx.isOwner
      ? '∞ Unlimited'
      : 'Active'
  const quotaBar = status ? buildQuotaBar(status.limit, status.maxDaily) : '▰▰▰▰▰▰▰▰'

  const tagPills = catalog.map((g) => `${g.emoji} \`${g.key}\``).join(' • ')

  const lines = [
    `⌘ *${toBoldSans(BOT_NAME.toUpperCase())} 𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗖𝗘𝗡𝗧𝗘𝗥* ⌘`,
    '',
    '✦ *𝗢𝗣𝗘𝗥𝗔𝗧𝗢𝗥 𝗣𝗥𝗢𝗙𝗜𝗟𝗘*',
    `> ◈ *User:* ${m.pushName || 'Operator'}`,
    `> ◈ *Clearance:* ${tierLabel}`,
    `> ◈ *Daily Quota:* ${quotaText} (${quotaBar})`,
    '',
    '✦ *𝗦𝗬𝗦𝗧𝗘𝗠 𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬*',
    `> ◈ *Engine:* ${BOT_NAME} v2.5`
  ]

  if (DEVELOPER) lines.push(`> ◈ *Architect:* ${DEVELOPER}`)

  lines.push(
    `> ◈ *Prefix:* \`${prefix}\``,
    `> ◈ *Registry:* ${totalCommands(catalog)} Commands (${catalog.length} Modules)`,
    `> ◈ *Uptime:* ${formatUptime(process.uptime())}`,
    '',
    '✦ *𝗟𝗢𝗔𝗗𝗘𝗗 𝗠𝗢𝗗𝗨𝗟𝗘 𝗧𝗔𝗚𝗦*',
    `> ${tagPills}`,
    '',
    '▷ _Open the interactive module selector below to browse commands._'
  )

  return lines.join('\n')
}

const sendMainMenu = async (conn, m, ctx, catalog) => {
  const prefix = ctx.usedPrefix || '.'
  const nativeFlow = []
  if (CHANNEL_URL) nativeFlow.push({ text: '📢', url: CHANNEL_URL })
  if (WEBSITE_URL) nativeFlow.push({ text: '🌐', url: WEBSITE_URL })
  nativeFlow.push({ text: '\u0000', sections: categorySections(catalog, prefix) })

  const payload = {
    text: cardText(m, ctx, catalog),
    footer: `✦ ${BOT_NAME} OS • Select a module below`,
    nativeFlow
  }
  const quoted = (QUOTE_CONTACT && contactQuote(conn, m)) || m.raw
  const picture = await botPicture(conn)

  if (picture) {
    try {
      return await conn.sendButton(
        m.chat,
        {
          ...payload,
          document: picture,
          mimetype: DOC_MIME,
          fileName: DOC_LABEL,
          fileLength: String(DOC_FAKE_SIZE_TB * 1024 ** 4),
          jpegThumbnail: await conn
            .resize(picture, 300, 300, { out: 'jpeg', fit: 'cover' })
            .catch(() => picture)
        },
        quoted
      )
    } catch (err) {
      logger.warn(`[menu] document header failed: ${err?.message || err}`)
    }
  }
  return conn.sendButton(m.chat, payload, m.raw)
}

const sendCategory = async (conn, m, ctx, catalog, group) => {
  const prefix = ctx.usedPrefix || '.'
  const fullCategoryText = formatCategory(group, prefix)

  try {
    await conn.sendButton(
      m.chat,
      {
        text: fullCategoryText,
        footer: `✦ ${BOT_NAME} ◈ ${group.badge || group.title}`,
        nativeFlow: [
          { text: '\u0000', id: `${prefix}menu` },
          { text: '\u0000', sections: categorySections(catalog, prefix) }
        ]
      },
      m.raw
    )
  } catch (err) {
    logger.warn(`[menu] category buttons failed: ${err.message}`)
    await m.reply(fullCategoryText)
  }
}

const handler = async (m, ctx) => {
  const { conn, args, command } = ctx
  const prefix = ctx.usedPrefix || '.'
  const catalog = buildCatalog(ctx.plugins, { isOwner: ctx.isOwner })

  if (!catalog.length) {
    return m.reply('〘 ✕ 〙 *Empty Catalog*\n▷ _No commands are loaded into the system yet._')
  }

  const query =
    command.toLowerCase() === 'allmenu' || command.toLowerCase() === 'menuall'
      ? 'all'
      : String(args?.[0] || '').toLowerCase()

  // Single unified message for "menu all"
  if (query === 'all') {
    const singleAllText = formatAllCategories(catalog, prefix, BOT_NAME)
    try {
      return await conn.sendButton(
        m.chat,
        {
          text: singleAllText,
          footer: `✦ ${BOT_NAME} OS • Full Command Registry`,
          nativeFlow: [
            { text: '\u0000', id: `${prefix}menu` },
            { text: '\u0000', sections: categorySections(catalog, prefix) }
          ]
        },
        m.raw
      )
    } catch {
      return m.reply(singleAllText)
    }
  }

  if (query) {
    const group = findCategory(catalog, query)
    if (!group) {
      const available = catalog.map((g) => `\`${g.key}\``).join(' • ')
      return m.reply(
        [
          '〘 ✕ 〙 *𝗠𝗢𝗗𝗨𝗟𝗘 𝗡𝗢𝗧 𝗙𝗢𝗨𝗡𝗗*',
          '',
          `> ◈ *Searched Tag:* "${query}"`,
          `> ◈ *Available Tags:* ${available}`,
          '',
          `▷ _Use *${prefix}menu <tag>* to inspect a specific module._`
        ].join('\n')
      )
    }
    return sendCategory(conn, m, ctx, catalog, group)
  }

  try {
    await sendMainMenu(conn, m, ctx, catalog)
  } catch (err) {
    logger.warn(`[menu] buttons failed: ${err.message}`)
    const available = catalog.map((g) => `\`${g.key}\``).join(' • ')
    await m.reply(
      [
        cardText(m, ctx, catalog),
        '',
        '✦ *𝗔𝗩𝗔𝗜𝗟𝗔𝗕𝗟𝗘 𝗠𝗢𝗗𝗨𝗟𝗘𝗦*',
        `> ${available}`,
        '',
        `▷ _Use *${prefix}menu <tag>* or *${prefix}menu all*_`
      ].join('\n')
    )
  }
}

handler.help = ['menu [tag|all]']
handler.tags = ['main']
handler.command = ['menu', 'help', 'commands', 'allmenu', 'menuall']

export default handler