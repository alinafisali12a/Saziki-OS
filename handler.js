import { existsSync, readdirSync, statSync } from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'
import chokidar from 'chokidar'
import config from './config.js'
import logger from './lib/print.js'
import limitPremium, {
  linkIdentity,
  checkAccessBeforeExecute,
  commitLimitDeduction,
  getStatusSummary,
  isPremiumUser
} from './lib/limitPremium.js'

const registry = new Map()
const commandIndex = new Map()
const cooldowns = new Map()
const ownerErrorTimes = new Map()
let watcher = null
let reloadCount = 0

const toArray = (value) => {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}

const pluginName = (filePath) => path.basename(filePath, path.extname(filePath))

const digitsOnly = (value) =>
  String(value || '')
    .split('@')[0]
    .split(':')[0]
    .replace(/\D/g, '')

const normalizeSenderIdentity = async (conn, m) => {
  if (!m) return

  const rawSender = String(m.sender || m.key?.participant || m.key?.remoteJid || '').trim()
  const rawParticipant = String(m.key?.participant || m.participant || '').trim()

  const nonLidCandidates = [
    m.senderPn,
    m.key?.senderPn,
    m.key?.participantPn,
    rawSender,
    rawParticipant
  ].filter((v) => v && !String(v).endsWith('@lid'))

  let resolvedPn = null
  for (const candidate of nonLidCandidates) {
    const d = digitsOnly(candidate)
    if (d && d.length >= 7 && d.length <= 15) {
      resolvedPn = d
      break
    }
  }

  const lidCandidate = [
    rawSender,
    rawParticipant,
    m.senderLid,
    m.key?.senderLid,
    m.key?.participantLid
  ].find((v) => String(v || '').endsWith('@lid'))

  if (lidCandidate) {
    m.senderLid = digitsOnly(lidCandidate)
  }

  if (!resolvedPn && lidCandidate && conn?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const pnJid = await conn.signalRepository.lidMapping.getPNForLID(String(lidCandidate))
      const d = digitsOnly(pnJid)
      if (d) resolvedPn = d
    } catch {}
  }

  if (!resolvedPn && m.isGroup && typeof conn?.getGroupMetadata === 'function') {
    try {
      const meta = m.groupMetadata || (await conn.getGroupMetadata(m.chat, false).catch(() => null))
      if (meta) {
        m.groupMetadata = meta
        const lookupDigits = digitsOnly(lidCandidate || rawSender)
        const participant = (meta.participants || []).find((p) => {
          const ids = [p?.id, p?.lid, p?.jid, p?.pn].filter(Boolean)
          return ids.some(
            (id) => String(id) === String(lidCandidate) || digitsOnly(id) === lookupDigits
          )
        })
        if (participant) {
          const phoneSrc =
            participant.jid ||
            participant.pn ||
            participant.phoneNumber ||
            (!String(participant.id || '').endsWith('@lid') ? participant.id : '')
          const d = digitsOnly(phoneSrc)
          if (d && !String(phoneSrc).endsWith('@lid')) {
            resolvedPn = d
          }
        }
      }
    } catch {}
  }

  if (resolvedPn && m.senderLid) {
    linkIdentity(resolvedPn, m.senderLid)
  } else if (!resolvedPn && m.senderLid) {
    const mappedPn = limitPremium.resolveCanonicalKey({ lid: m.senderLid })
    if (mappedPn && !mappedPn.startsWith('lid:')) {
      resolvedPn = mappedPn
    }
  }

  if (resolvedPn) {
    m.senderPn = resolvedPn
    if (String(m.sender || '').endsWith('@lid')) {
      m.sender = `${resolvedPn}@s.whatsapp.net`
    }
  }
}

const extractInteractiveText = (m) => {
  let messageText = m?.text || ''
  if (m?.message?.listResponseMessage) {
    messageText = m.message.listResponseMessage.singleSelectReply?.selectedRowId || messageText
  } else if (m?.message?.buttonsResponseMessage) {
    messageText = m.message.buttonsResponseMessage.selectedButtonId || messageText
  } else if (m?.message?.templateButtonReplyMessage) {
    messageText = m.message.templateButtonReplyMessage.selectedId || messageText
  }
  return messageText
}

const collectFiles = (dir) => {
  const files = []
  if (!existsSync(dir)) return files
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.') || entry === 'node_modules') continue
    const full = path.join(dir, entry)
    const stats = statSync(full)
    if (stats.isDirectory()) files.push(...collectFiles(full))
    else if (/\.(m?js|cjs)$/.test(entry)) files.push(full)
  }
  return files
}

const validatePlugin = (mod) => {
  const handler = mod?.default || mod
  if (typeof handler !== 'function') {
    throw new Error('plugin must export a default async function')
  }
  return handler
}

const normalizeLimitCost = (limitFlag) => {
  if (limitFlag === true) return 1
  const num = Number(limitFlag)
  if (Number.isFinite(num) && num > 0) return Math.floor(num)
  return 0
}

const registerPlugin = (handler, filePath) => {
  const commands = toArray(handler.command).filter(Boolean)
  const entry = {
    handler,
    filePath,
    commands,
    tags: toArray(handler.tags),
    help: toArray(handler.help),
    owner: Boolean(handler.owner),
    premium: Boolean(handler.premium),
    limit: normalizeLimitCost(handler.limit),
    group: Boolean(handler.group),
    private: Boolean(handler.private),
    admin: Boolean(handler.admin),
    botAdmin: Boolean(handler.botAdmin),
    allowNoPrefix: Boolean(handler.allowNoPrefix),
    all: Boolean(handler.all),
    disabled: Boolean(handler.disabled),
    cooldown: Number.isFinite(handler.cooldown) ? handler.cooldown : null,
    before: typeof handler.before === 'function' ? handler.before : null,
    description: handler.description || ''
  }
  registry.set(filePath, entry)
  for (const command of commands) {
    if (command instanceof RegExp) continue
    commandIndex.set(String(command).toLowerCase(), entry)
  }
}

const removePlugin = (filePath) => {
  const existing = registry.get(filePath)
  if (!existing) return
  for (const [command, entry] of commandIndex.entries()) {
    if (entry.filePath === filePath) commandIndex.delete(command)
  }
  registry.delete(filePath)
}

export const loadPlugin = async (filePath) => {
  try {
    const moduleUrl = `${pathToFileURL(filePath).href}?v=${Date.now()}-${reloadCount++}`
    const mod = await import(moduleUrl)
    const handler = validatePlugin(mod, filePath)
    removePlugin(filePath)
    registerPlugin(handler, filePath)
    logger.plugin(`Loaded ${pluginName(filePath)}`)
    return true
  } catch (err) {
    logger.error(`Failed to load plugin ${pluginName(filePath)}: ${err.message}`)
    return false
  }
}

export const loadPlugins = async (dir = config.pluginFolder) => {
  registry.clear()
  commandIndex.clear()
  const files = collectFiles(dir)
  let loaded = 0
  for (const file of files) {
    if (await loadPlugin(file)) loaded++
  }
  logger.info(`Plugins loaded: ${loaded}/${files.length}`)
  return loaded
}

export const watchPlugins = (dir = config.pluginFolder) => {
  if (watcher || !config.pluginReload) return watcher
  if (!existsSync(dir)) return null
  watcher = chokidar.watch(dir, {
    ignoreInitial: true,
    depth: 5,
    ignored: /(^|[/\\])(\.|node_modules)/,
    awaitWriteFinish: { stabilityThreshold: config.pluginWatchDebounce, pollInterval: 100 }
  })
  const reload = (filePath) => {
    if (!/\.(m?js|cjs)$/.test(filePath)) return
    logger.plugin(`Change detected: ${pluginName(filePath)}`)
    loadPlugin(filePath)
  }
  watcher.on('add', reload)
  watcher.on('change', reload)
  watcher.on('unlink', (filePath) => {
    removePlugin(filePath)
    logger.plugin(`Removed ${pluginName(filePath)}`)
  })
  watcher.on('error', (err) => logger.warn(`Plugin watcher error: ${err.message}`))
  logger.info(`Plugin hot-reload active for ${dir}`)
  return watcher
}

export const closeWatcher = async () => {
  if (!watcher) return
  await watcher.close()
  watcher = null
}

const getPrefix = (text) => {
  if (!text) return null
  const prefixes = [...new Set([config.prefix, ...(config.commandPrefixes || [])])]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return prefix
  }
  return null
}

const parseArgs = (input) => {
  const args = []
  let current = ''
  let quote = null
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (/\s/.test(char)) {
      if (current) {
        args.push(current)
        current = ''
      }
    } else {
      current += char
    }
  }
  if (current) args.push(current)
  return args
}

const resolveCommand = (text) => {
  const prefix = getPrefix(text)
  if (!prefix) return null
  const rest = text.slice(prefix.length).trim()
  if (!rest) return null
  if (rest.length > config.maxCommandLength) return null
  const [word, ...tail] = rest.split(/\s+/)
  const command = word.toLowerCase()
  const entry = commandIndex.get(command)
  let plugin = entry
  let matched = command
  if (!entry) {
    for (const candidate of registry.values()) {
      for (const pattern of candidate.commands) {
        if (pattern instanceof RegExp && pattern.test(rest)) {
          plugin = candidate
          matched = rest.match(pattern)?.[0] || command
          break
        }
      }
      if (plugin) break
    }
  }
  if (!plugin) {
    return { prefix, command, args: parseArgs(tail.join(' ')), text: rest, plugin: null }
  }
  const consumed = matched.includes(' ') ? matched : word
  const argsText = rest.slice(consumed.length).trim()
  return { prefix, command, args: parseArgs(argsText), text: rest, plugin }
}

export const isOwner = (m) => {
  if (m?.senderIsOwner) return true
  const ownerList = (config.ownerNumbers || []).map(digitsOnly).filter(Boolean)
  const candidates = [
    m?.senderPn,
    m?.sender,
    m?.key?.participantPn,
    m?.key?.senderPn,
    m?.key?.participant
  ]
    .filter((v) => v && !String(v).endsWith('@lid'))
    .map(digitsOnly)
    .filter(Boolean)

  return candidates.some((num) => ownerList.includes(num))
}

const remainingCooldown = (key, ms) => {
  const last = cooldowns.get(key)
  if (!last) return 0
  const diff = last + ms - Date.now()
  return diff > 0 ? diff : 0
}

const markCooldown = (key) => {
  cooldowns.set(key, Date.now())
  const timer = setTimeout(() => {
    cooldowns.delete(key)
  }, 10 * 60 * 1000)
  if (typeof timer.unref === 'function') timer.unref()
}

export const notifyOwner = async (conn, text) => {
  if (!config.ownerErrorNotify) return
  const owner = digitsOnly(config.ownerNumbers?.[0])
  if (!owner) return
  const jid = `${owner}@s.whatsapp.net`
  try {
    await conn.sendMessage(jid, { text })
  } catch (err) {
    logger.warn(`Owner notification failed: ${err.message}`)
  }
}

const reportError = async (conn, plugin, m, err) => {
  const key = `${plugin.filePath}:${err.message}`
  const last = ownerErrorTimes.get(key) || 0
  if (Date.now() - last < config.ownerErrorCooldown) return
  ownerErrorTimes.set(key, Date.now())
  const lines = [
    '〘 ✕ 〙 *𝗣𝗟𝗨𝗚𝗜𝗡 𝗘𝗥𝗥𝗢𝗥*',
    '',
    `> ◈ *Plugin:* ${pluginName(plugin.filePath)}`,
    `> ◈ *Command:* ${m.command || '-'}`,
    `> ◈ *Chat:* ${m.chat}`,
    `> ◈ *Sender:* ${m.sender}`,
    `> ◈ *Error:* ${err.message}`
  ]
  await notifyOwner(conn, lines.join('\n'))
}

const refreshGroupPermissions = async (conn, m) => {
  if (!m.isGroup || m.groupMetadata) return
  if (typeof conn.getGroupMetadata !== 'function') return
  const metadata = await conn.getGroupMetadata(m.chat, true)
  if (!metadata) return
  m.groupMetadata = metadata

  const senderDigits = new Set(
    [m.senderPn, m.sender, m.senderLid, m.key?.participant, m.key?.participantPn]
      .map(digitsOnly)
      .filter(Boolean)
  )
  const botDigits = new Set(
    [conn.user?.id, conn.user?.lid, conn.user?.pn].map(digitsOnly).filter(Boolean)
  )

  const matchesSet = (p, targetSet) => {
    const pIds = [p?.id, p?.lid, p?.jid, p?.pn].map(digitsOnly).filter(Boolean)
    return pIds.some((id) => targetSet.has(id))
  }

  const participant = metadata.participants?.find((p) => matchesSet(p, senderDigits))
  const bot = metadata.participants?.find((p) => matchesSet(p, botDigits))

  m.senderIsAdmin = Boolean(participant?.admin === 'admin' || participant?.admin === 'superadmin')
  m.senderIsSuperAdmin = Boolean(participant?.admin === 'superadmin')
  m.botIsAdmin = Boolean(bot?.admin === 'admin' || bot?.admin === 'superadmin')
  m.botIsSuperAdmin = Boolean(bot?.admin === 'superadmin')
}

const permissionError = (m, plugin) => {
  if (plugin.owner && !isOwner(m)) {
    return '〘 ✕ 〙 *Owner Only*\n▷ _This command is restricted to the bot owner._'
  }
  if (plugin.group && !m.isGroup) {
    return '〘 ✕ 〙 *Group Only*\n▷ _This command can only be used inside a group chat._'
  }
  if (plugin.private && m.isGroup) {
    return '〘 ✕ 〙 *Private Chat Only*\n▷ _This command can only be used in a private chat._'
  }
  if (plugin.admin && !m.senderIsAdmin && !isOwner(m)) {
    return '〘 ✕ 〙 *Admin Only*\n▷ _This command is restricted to group administrators._'
  }
  if (plugin.botAdmin && !m.botIsAdmin && !isOwner(m)) {
    return '〘 ✕ 〙 *Bot Admin Required*\n▷ _Promote the bot to group admin to use this command._'
  }
  return null
}

const isUsageOrValidationReply = (text) => {
  if (typeof text !== 'string') return false
  return (
    text.includes('〘 ✕ 〙') ||
    text.includes('〘 ⚠ 〙') ||
    /\b(usage|example|missing|invalid|provide|specify)\b/i.test(text)
  )
}

const runBeforeHandlers = async (conn, m) => {
  for (const plugin of registry.values()) {
    if (plugin.disabled || typeof plugin.before !== 'function') continue
    try {
      const handled = await plugin.before(conn, m, {
        conn,
        m,
        config,
        command: m.command || '',
        args: m.args || [],
        text: m.text || '',
        usedPrefix: m.prefix || config.prefix,
        limitPremium,
        logger
      })
      if (handled === true) return true
    } catch (err) {
      logger.error(`Before-hook ${pluginName(plugin.filePath)} failed: ${err.message}`)
    }
  }
  return false
}

export const handleMessage = async (conn, m) => {
  if (m?.isNewsletter || m?.isBroadcast) return
  await normalizeSenderIdentity(conn, m)
  const ownerFlag = isOwner(m)
  if (m?.isStatus && !ownerFlag) return

  if (await runBeforeHandlers(conn, m)) return

  const interactiveText = extractInteractiveText(m)
  if (interactiveText) {
    m.text = interactiveText
  }

  if (!m?.text) {
    await runAllHandlers(conn, m)
    return
  }

  const parsed = resolveCommand(m.text)
  if (!parsed) {
    await runAllHandlers(conn, m)
    return
  }

  m.prefix = parsed.prefix
  m.command = parsed.command
  m.args = parsed.args
  m.text = parsed.text

  if (!parsed.plugin) {
    await runAllHandlers(conn, m)
    return
  }

  const plugin = parsed.plugin
  if (plugin.disabled) {
    await m
      .reply('〘 ✕ 〙 *Command Disabled*\n▷ _This command is currently disabled by the owner._')
      .catch(() => {})
    return
  }

  if (!plugin.all) {
    if (m.isGroup && (plugin.admin || plugin.botAdmin || plugin.group)) {
      await refreshGroupPermissions(conn, m).catch(() => {})
    }
    const warning = permissionError(m, plugin)
    if (warning) {
      await m.reply(warning).catch(() => {})
      return
    }
  }

  const access = checkAccessBeforeExecute(m, plugin, ownerFlag)
  if (!access.allowed) {
    await m.reply(access.message).catch(() => {})
    return
  }

  const cooldown = plugin.cooldown ?? config.cooldownMs
  if (cooldown > 0 && !ownerFlag) {
    const key = `${m.senderPn || m.sender}:${m.command}`
    const remaining = remainingCooldown(key, cooldown)
    if (remaining > 0) {
      await m
        .reply(
          `〘 ⏳ 〙 *Cooldown Active*\n▷ _Please wait ${Math.ceil(remaining / 1000)}s before using *${m.prefix}${m.command}* again._`
        )
        .catch(() => {})
      return
    }
    markCooldown(key)
  }

  await execute(conn, m, plugin, {
    command: m.command,
    args: m.args,
    text: m.text,
    prefix: m.prefix,
    ownerFlag,
    limitCost: access.cost
  })
}

const buildContext = (conn, m, plugin, extra) => {
  const ownerFlag = extra.ownerFlag ?? isOwner(m)
  return {
    conn,
    m,
    config,
    command: extra.command,
    args: extra.args,
    text: extra.text,
    usedPrefix: extra.prefix,
    plugins: registry,
    commands: commandIndex,
    isOwner: ownerFlag,
    isPremium: isPremiumUser(m, ownerFlag),
    userStatus: getStatusSummary(m, ownerFlag),
    limitPremium,
    skipLimit: () => {
      m.skipLimit = true
    },
    getCategories,
    getPlugins,
    getCommands,
    reply: (content, options) => m.reply(content, options),
    logger
  }
}

const execute = async (conn, m, plugin, extra) => {
  const originalReply = m.reply ? m.reply.bind(m) : null
  let replyCount = 0
  let lastReplyText = ''

  if (originalReply) {
    m.reply = async (content, options) => {
      replyCount++
      if (typeof content === 'string') {
        lastReplyText = content
      } else if (content && typeof content === 'object' && typeof content.text === 'string') {
        lastReplyText = content.text
      } else {
        lastReplyText = '[media]'
      }
      return originalReply(content, options)
    }
  }

  try {
    const ctx = buildContext(conn, m, plugin, extra)
    const result = await plugin.handler(m, ctx)

    if (result !== undefined && result !== null) {
      if (typeof result === 'string') await m.reply(result)
      else if (Buffer.isBuffer(result)) await m.reply(result)
    }

    const onlySentValidationError =
      replyCount === 1 && isUsageOrValidationReply(lastReplyText)

    if (extra.limitCost > 0 && !m.skipLimit && !onlySentValidationError) {
      commitLimitDeduction(m, extra.limitCost, extra.ownerFlag)
    }
  } catch (err) {
    logger.error(`Plugin ${pluginName(plugin.filePath)} failed: ${err.message}`)
    if (config.ownerErrorNotify) await reportError(conn, plugin, m, err)
    if (originalReply) {
      await originalReply(
        '〘 ✕ 〙 *Execution Error*\n▷ _An unexpected error occurred while running this command._'
      ).catch(() => {})
    }
  } finally {
    if (originalReply) m.reply = originalReply
  }
}

const runAllHandlers = async (conn, m) => {
  if (m.fromMe) return
  if (m.text && m.text.includes('Duration:')) return
  if (
    m.text &&
    (m.text.startsWith('sng_sel_') ||
      m.text.startsWith('sng_dl_') ||
      m.text.startsWith('[play]'))
  ) {
    return
  }

  for (const plugin of registry.values()) {
    if (!plugin.all || plugin.disabled) continue
    try {
      await plugin.handler(
        m,
        buildContext(conn, m, plugin, {
          command: m.command || '',
          args: m.args || [],
          text: m.text || '',
          prefix: m.prefix || ''
        })
      )
    } catch (err) {
      logger.error(`Global handler ${pluginName(plugin.filePath)} failed: ${err.message}`)
    }
  }
}

export const getPlugins = () => registry
export const getCommands = () => commandIndex

export const pluginStats = () => ({
  plugins: registry.size,
  commands: commandIndex.size
})

export const reloadPlugins = async (target) => {
  const errors = []
  let reloaded = 0
  let failed = 0
  const files = target
    ? [path.isAbsolute(target) ? target : path.join(config.pluginFolder, target)]
    : collectFiles(config.pluginFolder)
  for (const file of files) {
    if (!existsSync(file)) {
      errors.push(`Not found: ${file}`)
      failed++
      continue
    }
    try {
      const moduleUrl = `${pathToFileURL(file).href}?v=${Date.now()}-${reloadCount++}`
      const mod = await import(moduleUrl)
      const handler = validatePlugin(mod, file)
      removePlugin(file)
      registerPlugin(handler, file)
      reloaded++
    } catch (err) {
      failed++
      errors.push(`${pluginName(file)}: ${err.message}`)
    }
  }
  return { reloaded, failed, errors }
}

export const getCategories = () => {
  const categories = new Map()
  for (const plugin of registry.values()) {
    const tags = plugin.tags.length ? plugin.tags : ['general']
    for (const tag of tags) {
      if (!categories.has(tag)) categories.set(tag, [])
      const list = categories.get(tag)
      for (const command of plugin.commands) {
        const name = command instanceof RegExp ? String(command) : String(command)
        if (!list.some((item) => item.command === name)) {
          list.push({
            command: name,
            help: plugin.help,
            description: plugin.description,
            limit: plugin.limit,
            premium: plugin.premium
          })
        }
      }
    }
  }
  return categories
}

export default {
  loadPlugin,
  loadPlugins,
  watchPlugins,
  closeWatcher,
  handleMessage,
  notifyOwner,
  isOwner,
  getPlugins,
  getCommands,
  getCategories,
  limitPremium
}