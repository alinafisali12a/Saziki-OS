const UPPER_OFFSET = 0x1d5d4 - 65
const LOWER_OFFSET = 0x1d5ee - 97
const DIGIT_OFFSET = 0x1d7ec - 48

export const toBoldSans = (str) =>
  String(str || '')
    .split('')
    .map((ch) => {
      const code = ch.charCodeAt(0)
      if (code >= 65 && code <= 90) return String.fromCodePoint(code + UPPER_OFFSET)
      if (code >= 97 && code <= 122) return String.fromCodePoint(code + LOWER_OFFSET)
      if (code >= 48 && code <= 57) return String.fromCodePoint(code + DIGIT_OFFSET)
      return ch
    })
    .join('')

export const TAG_META = {
  main: { emoji: '⌘', badge: 'CORE ENGINE', title: 'Main & Dashboard', group: 'core' },
  ai: { emoji: '✦', badge: 'NEURAL LABS', title: 'Artificial Intelligence', group: 'core' },
  voip: { emoji: '◈', badge: 'WEBRTC ENGINE', title: 'VoIP & Call Streams', group: 'core' },
  downloader: { emoji: '⬇', badge: 'MEDIA CLOUD', title: 'Media Downloader', group: 'media' },
  tools: { emoji: '⚙', badge: 'UTILITY SUITE', title: 'Tools & Utilities', group: 'media' },
  utility: { emoji: '🧰', badge: 'UTILITY SUITE', title: 'System Utilities', group: 'media' },
  sticker: { emoji: '🎨', badge: 'STUDIO', title: 'Sticker Studio', group: 'media' },
  group: { emoji: '🛡', badge: 'MODERATION', title: 'Group Management', group: 'media' },
  admin: { emoji: '🛡️', badge: 'ADMINISTRATION', title: 'Admin Controls', group: 'media' },
  fun: { emoji: '🎮', badge: 'ARCADE ZONE', title: 'Fun & Entertainment', group: 'media' },
  game: { emoji: '🎲', badge: 'ARCADE ZONE', title: 'Games', group: 'media' },
  games: { emoji: '🎲', badge: 'ARCADE ZONE', title: 'Games', group: 'media' },
  search: { emoji: '🔎', badge: 'INDEXER', title: 'Search & Discovery', group: 'media' },
  internet: { emoji: '🌐', badge: 'WEB ENGINE', title: 'Internet & Web', group: 'media' },
  media: { emoji: '🎬', badge: 'MEDIA LAB', title: 'Media & Audio', group: 'media' },
  music: { emoji: '🎵', badge: 'AUDIO STREAM', title: 'Music & Audio', group: 'media' },
  info: { emoji: 'ℹ️', badge: 'TELEMETRY', title: 'Information', group: 'core' },
  economy: { emoji: '💰', badge: 'ECONOMY', title: 'Economy & Points', group: 'media' },
  security: { emoji: '🔒', badge: 'SECURITY', title: 'Security & Guards', group: 'admin' },
  demo: { emoji: '🧪', badge: 'SANDBOX', title: 'Demo & Experimental', group: 'admin' },
  owner: { emoji: '👑', badge: 'ROOT ACCESS', title: 'Owner & Sub-Bots', group: 'admin' },
  general: { emoji: '📁', badge: 'GENERAL', title: 'General Commands', group: 'media' }
}

const capitalize = (value) => String(value).charAt(0).toUpperCase() + String(value).slice(1)

export const tagMeta = (tag) => {
  const key = String(tag || 'general').trim().toLowerCase()
  const meta = TAG_META[key]
  return {
    key,
    emoji: meta?.emoji || '◈',
    badge: meta?.badge || 'MODULE',
    title: meta?.title || capitalize(key),
    boldTitle: toBoldSans((meta?.title || capitalize(key)).toUpperCase()),
    group: meta?.group || 'media'
  }
}

const toArray = (value) => (!value ? [] : Array.isArray(value) ? value : [value])

const commandNames = (entry) =>
  toArray(entry.commands || entry.command)
    .filter((c) => typeof c === 'string')
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean)

const extractUniqueUsages = (entry, names) => {
  const rawHelp = toArray(entry.help)
    .filter((h) => typeof h === 'string' && h.trim())
    .map((h) => h.trim().replace(/^[./!#]+/, ''))

  const list = rawHelp.length ? rawHelp : [names[0]]
  const unique = []
  const seen = new Set()

  for (const u of list) {
    const baseCmd = u.split(/\s+/)[0].toLowerCase()
    if (!baseCmd || seen.has(baseCmd)) continue
    seen.add(baseCmd)
    unique.push(u)
  }

  return unique
}

/**
 * Builds the deduplicated catalog from the loader registry (without command descriptions).
 */
export const buildCatalog = (plugins, { isOwner = false } = {}) => {
  const groups = new Map()
  const globalSeenCmds = new Set()
  const values = plugins instanceof Map ? plugins.values() : Object.values(plugins || {})

  for (const entry of values) {
    if (!entry || entry.disabled || entry.handler?.hidden) continue
    if (entry.owner && !isOwner) continue

    const names = commandNames(entry)
    if (!names.length) continue

    const primaryTag = toArray(entry.tags).filter(Boolean)[0] || 'general'
    const meta = tagMeta(primaryTag)
    if (!groups.has(meta.key)) {
      groups.set(meta.key, { ...meta, items: [] })
    }

    const group = groups.get(meta.key)
    const usages = extractUniqueUsages(entry, names)
    const limitCost = Number(entry.limit) > 0 ? Number(entry.limit) : entry.limit === true ? 1 : 0

    const flags = [
      entry.owner && 'owner',
      entry.premium && 'premium',
      limitCost > 0 && `limit:${limitCost}`,
      entry.admin && 'admin',
      entry.group && 'group',
      entry.private && 'private',
      entry.botAdmin && 'botAdmin'
    ].filter(Boolean)

    for (const usageStr of usages) {
      const baseCmd = usageStr.split(/\s+/)[0].toLowerCase()
      if (globalSeenCmds.has(baseCmd)) continue
      globalSeenCmds.add(baseCmd)

      group.items.push({
        cmd: baseCmd,
        names: [baseCmd],
        usage: [usageStr],
        flags
      })
    }
  }

  const list = [...groups.values()].filter((g) => g.items.length > 0)
  for (const group of list) {
    group.items.sort((a, b) => a.cmd.localeCompare(b.cmd))
  }

  list.sort((a, b) =>
    a.key === 'main' ? -1 : b.key === 'main' ? 1 : a.title.localeCompare(b.title)
  )
  return list
}

export const totalCommands = (catalog) => {
  let count = 0
  for (const group of catalog) {
    count += group.items.length
  }
  return count
}

export const findCategory = (catalog, query) => {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return null
  return (
    catalog.find((g) => g.key === q) ||
    catalog.find((g) => g.title.toLowerCase() === q) ||
    catalog.find((g) => g.key.startsWith(q)) ||
    null
  )
}

const formatFlags = (flags = []) => {
  const badges = []
  for (const f of flags) {
    if (f === 'owner') badges.push('〘 🛡️ OWN 〙')
    else if (f === 'premium') badges.push('〘 👑 VIP 〙')
    else if (f.startsWith('limit:')) badges.push(`〘 ⚡ ${f.split(':')[1]}L 〙`)
    else if (f === 'admin') badges.push('〘 🛡️ ADM 〙')
    else if (f === 'group') badges.push('〘 👥 GRP 〙')
  }
  return badges.length ? ` ${badges.join(' ')}` : ''
}

/** Formats one category without descriptions and without duplicates. */
export const formatCategory = (group, prefix = '.') => {
  const lines = [
    `⌘ *${group.emoji} ${group.boldTitle || toBoldSans(group.title.toUpperCase())}* ⌘`,
    '',
    `> ✦ *Classification:* ${group.badge || 'MODULE'}`,
    `> ✦ *Commands:* ${group.items.length} Active`,
    '',
    '✦ *𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗟𝗜𝗦𝗧*'
  ]

  group.items.forEach((item, idx) => {
    const num = String(idx + 1).padStart(2, '0')
    const u = item.usage[0] || item.cmd
    const formattedUsage = u.startsWith(prefix) ? u : `${prefix}${u}`
    lines.push(`> ◈ *${num}.* \`${formattedUsage}\`${formatFlags(item.flags)}`)
  })

  lines.push('', '▷ _Legend: 👑 VIP = Premium • ⚡ L = Limit • 🛡️ OWN = Owner_')
  return lines.join('\n')
}

/** Formats all categories into a single unified message string. */
export const formatAllCategories = (catalog, prefix = '.', botName = 'Saziki') => {
  const header = [
    `⌘ *${toBoldSans(botName.toUpperCase())} 𝗙𝗨𝗟𝗟 𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗜𝗡𝗗𝗘𝗫* ⌘`,
    '',
    `> ✦ *Total Categories:* ${catalog.length} Modules`,
    `> ✦ *Total Commands:* ${totalCommands(catalog)} Commands`,
    ''
  ]

  const sections = catalog.map((group) => {
    const rows = group.items.map((item, idx) => {
      const num = String(idx + 1).padStart(2, '0')
      const u = item.usage[0] || item.cmd
      const formattedUsage = u.startsWith(prefix) ? u : `${prefix}${u}`
      return `> ◈ *${num}.* \`${formattedUsage}\`${formatFlags(item.flags)}`
    })

    return [
      `✦ *${group.emoji} ${group.boldTitle || toBoldSans(group.title.toUpperCase())}* (${group.items.length})`,
      ...rows
    ].join('\n')
  })

  return [
    ...header,
    sections.join('\n\n'),
    '',
    '▷ _Legend: ?? VIP = Premium • ⚡ L = Limit • 🛡️ OWN = Owner_'
  ].join('\n')
}

export const chunkText = (text, max = 3500) => {
  const chunks = []
  let current = ''
  for (const line of String(text).split('\n')) {
    if ((current + '\n' + line).length > max && current) {
      chunks.push(current)
      current = line
    } else {
      current = current ? `${current}\n${line}` : line
    }
  }
  if (current) chunks.push(current)
  return chunks
}

/** Stylish Cyber-Luxury Sections for NativeFlow Drawer */
export const categorySections = (catalog, prefix = '.', command = 'menu') => {
  const quickRows = [
    {
      header: '〘 ⚡ FULL SYSTEM INDEX 〙',
      title: '⌘ 𝗩𝗜𝗘𝗪 𝗔𝗟𝗟 𝗖𝗢𝗠𝗠𝗔𝗡𝗗𝗦',
      description: `✦ Display all ${totalCommands(catalog)} commands in one message`,
      id: `${prefix}${command} all`
    },
    {
      header: '〘 👑 ACCOUNT & QUOTA 〙',
      title: '✦ 𝗠𝗬 𝗟𝗜𝗠𝗜𝗧 & 𝗩𝗜𝗣 𝗦𝗧𝗔𝗧𝗨𝗦',
      description: '✦ Check remaining daily quota & VIP membership',
      id: `${prefix}limit`
    },
    {
      header: '〘 🌐 CLOUD TELEMETRY 〙',
      title: '◈ 𝗦𝗬𝗦𝗧𝗘𝗠 𝗣𝗜𝗡𝗚 & 𝗛𝗘𝗔𝗟𝗧𝗛',
      description: '✦ Inspect real-time latency, RAM & server uptime',
      id: `${prefix}ping`
    }
  ]

  const coreRows = []
  const mediaRows = []
  const adminRows = []

  catalog.forEach((g, idx) => {
    const num = String(idx + 1).padStart(2, '0')
    const sample = g.items
      .slice(0, 3)
      .map((item) => `${prefix}${item.cmd}`)
      .join(', ')

    const row = {
      header: `〘 ${num} • ${g.badge || 'MODULE'} 〙`,
      title: `${g.emoji} ${g.boldTitle || toBoldSans(g.title.toUpperCase())}`.slice(0, 48),
      description: `✦ ${g.items.length} Cmds ◈ ${sample}`,
      id: `${prefix}${command} ${g.key}`
    }

    if (g.group === 'core') coreRows.push(row)
    else if (g.group === 'admin') adminRows.push(row)
    else mediaRows.push(row)
  })

  const sections = [
    {
      title: '⌘ 𝗤𝗨𝗜𝗖𝗞 𝗔𝗖𝗖𝗘𝗦𝗦 & 𝗧𝗘𝗟𝗘𝗠𝗘𝗧𝗥𝗬 ⌘',
      highlight_label: 'Saziki OS',
      rows: quickRows
    }
  ]

  if (coreRows.length) {
    sections.push({
      title: '✦ 𝗖𝗢𝗥𝗘 & 𝗜𝗡𝗧𝗘𝗟𝗟𝗜𝗚𝗘𝗡𝗖𝗘 𝗠𝗢𝗗𝗨𝗟𝗘𝗦 ✦',
      rows: coreRows
    })
  }

  if (mediaRows.length) {
    sections.push({
      title: '✦ 𝗠𝗘𝗗𝗜𝗔, 𝗧𝗢𝗢𝗟𝗦 & 𝗚𝗥𝗢𝗨𝗣 𝗦𝗨𝗜𝗧𝗘 ✦',
      rows: mediaRows
    })
  }

  if (adminRows.length) {
    sections.push({
      title: '✦ 𝗥𝗢𝗢𝗧 & 𝗦𝗬𝗦𝗧𝗘𝗠 𝗔𝗗𝗠𝗜𝗡𝗜𝗦𝗧𝗥𝗔𝗧𝗜𝗢𝗡 ✦',
      rows: adminRows
    })
  }

  return sections
}

export default {
  TAG_META,
  tagMeta,
  toBoldSans,
  buildCatalog,
  totalCommands,
  findCategory,
  formatCategory,
  formatAllCategories,
  chunkText,
  categorySections
}