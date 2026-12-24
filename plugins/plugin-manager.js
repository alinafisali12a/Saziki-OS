import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import config from '../config.js'
import { loadPlugin, reloadPlugins, getPlugins, getCommands } from '../handler.js'

const execFileAsync = promisify(execFile)

// Pending interactive file-upload sessions (Owner JID -> Session Info)
const pendingUploads = new Map()
const UPLOAD_TIMEOUT_MS = 60 * 1000

const sanitizePluginFileName = (input) => {
  const raw = String(input || '')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .replace(/^\.+/, '')

  if (!raw) return null
  if (/\.(m?js|cjs)$/i.test(raw)) return raw
  return `${raw}.js`
}

const extractDocumentMeta = (msgObj) => {
  if (!msgObj) return null
  const message = msgObj.message || {}
  const docMsg =
    message.documentMessage ||
    message.documentWithCaptionMessage?.message?.documentMessage ||
    (msgObj.mtype === 'documentMessage' ? msgObj.msg : null)

  if (!docMsg) return null
  return {
    fileName: docMsg.fileName || 'plugin.js',
    mimetype: docMsg.mimetype || '',
    fileLength: Number(docMsg.fileLength || 0),
    target: msgObj
  }
}

const downloadBufferFromTarget = async (conn, target) => {
  if (!target) return null
  if (typeof target.download === 'function') {
    const buf = await target.download().catch(() => null)
    if (buf && buf.length) return buf
  }
  if (typeof conn?.downloadMediaMessage === 'function') {
    const buf = await conn.downloadMediaMessage(target.raw || target).catch(() => null)
    if (buf && buf.length) return buf
  }
  return null
}

const cleanErrorOutput = (rawError, stagingPath, displayFileName) => {
  if (!rawError) return 'Unknown error'
  const raw = String(rawError.stderr || rawError.stack || rawError.message || rawError)
  const stagingUrl = pathToFileURL(stagingPath).href

  return raw
    .replaceAll(stagingUrl, displayFileName)
    .replaceAll(stagingPath, displayFileName)
    .split('\n')
    .filter((line) => !line.includes('node:internal/modules'))
    .slice(0, 10)
    .join('\n')
    .trim()
}

/**
 * Validates plugin code in a hidden staging file inside plugins/ so relative imports work
 * without triggering chokidar before verification completes.
 */
const validatePluginCode = async (codeBuffer, fileName) => {
  const pluginDir = config.pluginFolder || path.join(process.cwd(), 'plugins')
  if (!fs.existsSync(pluginDir)) {
    fs.mkdirSync(pluginDir, { recursive: true })
  }

  const stagingName = `.staging_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.js`
  const stagingPath = path.join(pluginDir, stagingName)

  try {
    fs.writeFileSync(stagingPath, codeBuffer)

    // Stage 1: Node.js Syntax Verification (node --check)
    try {
      await execFileAsync(process.execPath, ['--check', stagingPath], {
        timeout: 10000
      })
    } catch (syntaxErr) {
      return {
        ok: false,
        stage: 'Syntax Check (node --check)',
        error: cleanErrorOutput(syntaxErr, stagingPath, fileName)
      }
    }

    // Stage 2: Dynamic ES Module Import & Dependency Resolution
    let importedMod = null
    try {
      const testUrl = `${pathToFileURL(stagingPath).href}?validate=${Date.now()}`
      importedMod = await import(testUrl)
    } catch (importErr) {
      return {
        ok: false,
        stage: 'Module Import & Dependencies',
        error: cleanErrorOutput(importErr, stagingPath, fileName)
      }
    }

    // Stage 3: Handler Export Contract Verification
    const exportedHandler = importedMod?.default || importedMod
    if (typeof exportedHandler !== 'function') {
      return {
        ok: false,
        stage: 'Handler Export Structure',
        error: 'Plugin must export a default async function (export default async function handler).'
      }
    }

    const toArr = (v) => (!v ? [] : Array.isArray(v) ? v : [v])
    const commands = toArr(exportedHandler.command || exportedHandler.commands).filter(Boolean)
    const tags = toArr(exportedHandler.tags).filter(Boolean)
    const help = toArr(exportedHandler.help).filter(Boolean)
    const hasHooks = Boolean(
      typeof exportedHandler.before === 'function' || exportedHandler.all
    )

    return {
      ok: true,
      meta: {
        commands: commands.map((c) => (c instanceof RegExp ? c.toString() : String(c))),
        tags: tags.length ? tags : ['general'],
        help,
        owner: Boolean(exportedHandler.owner),
        premium: Boolean(exportedHandler.premium),
        limit:
          exportedHandler.limit === true
            ? 1
            : Number(exportedHandler.limit) > 0
              ? Number(exportedHandler.limit)
              : 0,
        hasHooks,
        sizeKb: (codeBuffer.length / 1024).toFixed(2)
      }
    }
  } finally {
    try {
      if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath)
    } catch {}
  }
}

const installVerifiedPlugin = async (codeBuffer, fileName) => {
  const pluginDir = config.pluginFolder || path.join(process.cwd(), 'plugins')
  const targetPath = path.join(pluginDir, fileName)
  const isUpdate = fs.existsSync(targetPath)
  const backupBuffer = isUpdate ? fs.readFileSync(targetPath) : null

  const validation = await validatePluginCode(codeBuffer, fileName)
  if (!validation.ok) {
    return {
      ok: false,
      isUpdate,
      stage: validation.stage,
      error: validation.error
    }
  }

  try {
    fs.writeFileSync(targetPath, codeBuffer)
    const loaded = await loadPlugin(targetPath)

    if (!loaded) {
      if (isUpdate && backupBuffer) {
        fs.writeFileSync(targetPath, backupBuffer)
        await loadPlugin(targetPath)
      } else if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath)
      }
      return {
        ok: false,
        isUpdate,
        stage: 'Registry Loader',
        error: 'Handler registry rejected the plugin during registration.'
      }
    }

    return {
      ok: true,
      isUpdate,
      filePath: targetPath,
      meta: validation.meta
    }
  } catch (err) {
    if (isUpdate && backupBuffer) {
      try {
        fs.writeFileSync(targetPath, backupBuffer)
        await loadPlugin(targetPath)
      } catch {}
    }
    return {
      ok: false,
      isUpdate,
      stage: 'Filesystem Write',
      error: err.message
    }
  }
}

const formatInstallResult = (fileName, res) => {
  if (!res.ok) {
    return [
      '〘 ✕ 〙 *𝗣𝗟𝗨𝗚𝗜𝗡 𝗩𝗔𝗟𝗜𝗗𝗔𝗧𝗜𝗢𝗡 𝗙𝗔𝗜𝗟𝗘𝗗*',
      '',
      `> ✦ *File:* \`${fileName}\``,
      `> ✦ *Failed Stage:* ${res.stage}`,
      `> ✦ *Action:* ${res.isUpdate ? 'Update aborted (Previous version kept safe)' : 'Installation aborted'}`,
      '',
      '✦ *𝗘𝗥𝗥𝗢𝗥 𝗗𝗜𝗔𝗚𝗡𝗢𝗦𝗧𝗜𝗖𝗦*',
      '```',
      res.error,
      '```',
      '',
      '▷ _Fix the error above and send the file again._'
    ].join('\n')
  }

  const m = res.meta
  const cmdDisplay = m.commands.length
    ? m.commands.map((c) => `.${c}`).join(', ')
    : m.hasHooks
      ? 'Background Hook (before / all)'
      : 'None'

  const flags = [
    m.owner && 'Owner',
    m.premium && 'Premium',
    m.limit > 0 && `Limit (${m.limit})`
  ]
    .filter(Boolean)
    .join(' • ')

  return [
    `〘 ✓ 〙 *𝗣𝗟𝗨𝗚𝗜𝗡 ${res.isUpdate ? '𝗨𝗣𝗗𝗔𝗧𝗘𝗗' : '𝗜𝗡𝗦𝗧𝗔𝗟𝗟𝗘𝗗'} 𝗦𝗨𝗖𝗖𝗘𝗦𝗦𝗙𝗨𝗟𝗟𝗬*`,
    '',
    `> ✦ *File:* \`plugins/${fileName}\``,
    `> ✦ *Status:* Syntax & ESM Verified ✓`,
    `> ✦ *Action:* ${res.isUpdate ? 'Hot-Reloaded (Updated)' : 'Registered & Active'}`,
    `> ✦ *Size:* ${m.sizeKb} KB`,
    `> ◈ *Commands:* ${cmdDisplay}`,
    `> ◈ *Tags:* ${m.tags.join(', ')}`,
    `> ◈ *Flags:* ${flags || 'Standard'}`,
    '',
    '▷ _The plugin is now live and ready to use immediately._'
  ].join('\n')
}

const resolvePluginFile = (inputName) => {
  const pluginDir = config.pluginFolder || path.join(process.cwd(), 'plugins')
  const clean = sanitizePluginFileName(inputName)
  if (!clean) return null

  const direct = path.join(pluginDir, clean)
  if (fs.existsSync(direct)) return { fileName: clean, filePath: direct }

  const base = clean.replace(/\.(m?js|cjs)$/i, '').toLowerCase()
  const files = fs.existsSync(pluginDir) ? fs.readdirSync(pluginDir) : []
  const matched = files.find(
    (f) => f.toLowerCase() === clean.toLowerCase() || f.replace(/\.(m?js|cjs)$/i, '').toLowerCase() === base
  )

  if (matched) {
    return { fileName: matched, filePath: path.join(pluginDir, matched) }
  }
  return null
}

const handler = async (m, { conn, args, text, usedPrefix, command, isOwner }) => {
  if (!isOwner) {
    return m.reply('〘 ✕ 〙 *Owner Only*\n▷ _Plugin management is restricted to the bot owner._')
  }

  const cmd = command.toLowerCase()
  const senderKey = m.senderPn || m.sender

  // 1. ADD / SAVE PLUGIN (.addplugin / .sp / .saveplugin)
  if (['addplugin', 'saveplugin', 'sp', 'uploadplugin'].includes(cmd)) {
    const docMeta = extractDocumentMeta(m) || extractDocumentMeta(m.quoted)
    const customNameArg = sanitizePluginFileName(args[0])

    // Case A: Document attached in current message or quoted message
    if (docMeta) {
      const targetFileName = customNameArg || sanitizePluginFileName(docMeta.fileName)
      if (!targetFileName) {
        return m.reply('〘 ✕ 〙 *Invalid File Name*\n▷ _Could not determine a valid .js file name._')
      }

      await m.react?.('⏳').catch(() => {})
      const buffer = await downloadBufferFromTarget(conn, docMeta.target)
      if (!buffer || !buffer.length) {
        await m.react?.('✕').catch(() => {})
        return m.reply('〘 ✕ 〙 *Download Failed*\n▷ _Failed to read the attached plugin file._')
      }

      const result = await installVerifiedPlugin(buffer, targetFileName)
      await m.react?.(result.ok ? '✓' : '✕').catch(() => {})
      return m.reply(formatInstallResult(targetFileName, result))
    }

    // Case B: Quoted raw JavaScript text
    if (m.quoted?.text) {
      if (!customNameArg) {
        return m.reply(
          [
            '〘 ✕ 〙 *𝗠𝗜𝗦𝗦𝗜𝗡𝗚 𝗙𝗜𝗟𝗘 𝗡𝗔𝗠𝗘*',
            '',
            `> ◈ *Usage:* Reply to code with *${usedPrefix}${cmd} <name.js>*`,
            `> ◈ *Example:* ${usedPrefix}${cmd} weather.js`
          ].join('\n')
        )
      }

      await m.react?.('⏳').catch(() => {})
      const buffer = Buffer.from(m.quoted.text, 'utf-8')
      const result = await installVerifiedPlugin(buffer, customNameArg)
      await m.react?.(result.ok ? '✓' : '✕').catch(() => {})
      return m.reply(formatInstallResult(customNameArg, result))
    }

    // Case C: Interactive File-Drop Mode (Owner sends .addplugin first, then drops the .js file)
    const timer = setTimeout(() => {
      pendingUploads.delete(senderKey)
    }, UPLOAD_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()

    pendingUploads.set(senderKey, {
      chat: m.chat,
      customFileName: customNameArg,
      timer
    })

    return m.reply(
      [
        '⌘ *𝗔𝗪𝗔𝗜𝗧𝗜𝗡𝗚 𝗣𝗟𝗨𝗚𝗜𝗡 𝗙𝗜𝗟𝗘* ⌘',
        '',
        `> ✦ *Target Name:* ${customNameArg ? `\`${customNameArg}\`` : 'Auto-detect from file'}`,
        '> ✦ *Timeout:* 60 Seconds',
        '',
        '▷ _Send your *.js* document file in this chat now, or type *cancel* to abort._'
      ].join('\n')
    )
  }

  // 2. CHECK / TEST PLUGIN WITHOUT INSTALLING (.checkplugin / .cp)
  if (['checkplugin', 'testplugin', 'cp'].includes(cmd)) {
    const docMeta = extractDocumentMeta(m) || extractDocumentMeta(m.quoted)
    let buffer = null
    let fileName = sanitizePluginFileName(args[0]) || 'test-plugin.js'

    if (docMeta) {
      fileName = sanitizePluginFileName(docMeta.fileName) || fileName
      buffer = await downloadBufferFromTarget(conn, docMeta.target)
    } else if (m.quoted?.text) {
      buffer = Buffer.from(m.quoted.text, 'utf-8')
    } else if (args[0]) {
      const existing = resolvePluginFile(args[0])
      if (existing) {
        fileName = existing.fileName
        buffer = fs.readFileSync(existing.filePath)
      }
    }

    if (!buffer) {
      return m.reply(
        [
          '〘 ✕ 〙 *𝗡𝗢 𝗣𝗟𝗨𝗚𝗜𝗡 𝗧𝗢 𝗜𝗡𝗦𝗣𝗘𝗖𝗧*',
          '',
          `> ◈ *Option 1:* Reply to a *.js* file or code with *${usedPrefix}${cmd}*`,
          `> ◈ *Option 2:* Inspect an installed plugin with *${usedPrefix}${cmd} <name>*`
        ].join('\n')
      )
    }

    await m.react?.('⏳').catch(() => {})
    const res = await validatePluginCode(buffer, fileName)
    await m.react?.(res.ok ? '✓' : '✕').catch(() => {})

    if (!res.ok) {
      return m.reply(
        [
          '〘 ✕ 〙 *𝗗𝗜𝗔𝗚𝗡𝗢𝗦𝗧𝗜𝗖 𝗖𝗛𝗘𝗖𝗞 𝗙𝗔𝗜𝗟𝗘𝗗*',
          '',
          `> ✦ *File:* \`${fileName}\``,
          `> ✦ *Failed Stage:* ${res.stage}`,
          '',
          '✦ *𝗘𝗥𝗥𝗢𝗥 𝗧𝗥𝗔𝗖𝗘*',
          '```',
          res.error,
          '```'
        ].join('\n')
      )
    }

    const meta = res.meta
    return m.reply(
      [
        '〘 ✓ 〙 *𝗣𝗟𝗨𝗚𝗜𝗡 𝗗𝗜𝗔𝗚𝗡𝗢𝗦𝗧𝗜𝗖 𝗣𝗔𝗦𝗦𝗘𝗗*',
        '',
        `> ✦ *File:* \`${fileName}\` (${meta.sizeKb} KB)`,
        '> ✦ *Syntax (node --check):* Passed ✓',
        '> ✦ *ESM Imports:* Resolved ✓',
        '> ✦ *Default Export:* Async Function ✓',
        `> ◈ *Commands:* ${meta.commands.length ? meta.commands.map((c) => `.${c}`).join(', ') : 'None'}`,
        `> ◈ *Tags:* ${meta.tags.join(', ')}`,
        `> ◈ *Access Flags:* ${[meta.owner && 'Owner', meta.premium && 'VIP', meta.limit && `${meta.limit}L`].filter(Boolean).join(', ') || 'Standard'}`,
        '',
        `▷ _Use *${usedPrefix}addplugin* to install this file._`
      ].join('\n')
    )
  }

  // 3. GET / DOWNLOAD PLUGIN FILE (.getplugin / .gp)
  if (['getplugin', 'gp', 'dlplugin'].includes(cmd)) {
    if (!args[0]) {
      return m.reply(
        `〘 ✕ 〙 *Missing Plugin Name*\n▷ _Usage: ${usedPrefix}${cmd} <plugin_name>_`
      )
    }

    const found = resolvePluginFile(args[0])
    if (!found) {
      return m.reply(
        `〘 ✕ 〙 *Plugin Not Found*\n▷ _No plugin matching "${args[0]}" exists in plugins/._`
      )
    }

    const buffer = fs.readFileSync(found.filePath)
    await conn.sendMessage(
      m.chat,
      {
        document: buffer,
        fileName: found.fileName,
        mimetype: 'application/javascript',
        caption: [
          '⌘ *𝗣𝗟𝗨𝗚𝗜𝗡 𝗦𝗢𝗨𝗥𝗖𝗘 𝗙𝗜𝗟𝗘* ⌘',
          '',
          `> ✦ *File:* \`plugins/${found.fileName}\``,
          `> ✦ *Size:* ${(buffer.length / 1024).toFixed(2)} KB`,
          '',
          `▷ _Edit and reply with *${usedPrefix}addplugin* to update._`
        ].join('\n')
      },
      { quoted: m.raw || m }
    )
    return
  }

  // 4. DELETE PLUGIN (.delplugin / .dp)
  if (['delplugin', 'dp', 'rmplugin'].includes(cmd)) {
    if (!args[0]) {
      return m.reply(
        `〘 ✕ 〙 *Missing Plugin Name*\n▷ _Usage: ${usedPrefix}${cmd} <plugin_name>_`
      )
    }

    const found = resolvePluginFile(args[0])
    if (!found) {
      return m.reply(
        `〘 ✕ 〙 *Plugin Not Found*\n▷ _No plugin matching "${args[0]}" exists in plugins/._`
      )
    }

    const pluginsMap = getPlugins()
    const commandsMap = getCommands()
    const existingEntry = pluginsMap.get(found.filePath)

    if (existingEntry) {
      for (const [cmdName, entry] of commandsMap.entries()) {
        if (entry.filePath === found.filePath) commandsMap.delete(cmdName)
      }
      pluginsMap.delete(found.filePath)
    }

    fs.unlinkSync(found.filePath)

    return m.reply(
      [
        '〘 ✓ 〙 *𝗣𝗟𝗨𝗚𝗜𝗡 𝗥𝗘𝗠𝗢𝗩𝗘𝗗*',
        '',
        `> ✦ *Deleted File:* \`plugins/${found.fileName}\``,
        '> ✦ *Registry:* Commands Unregistered ✓'
      ].join('\n')
    )
  }

  // 5. LIST INSTALLED PLUGINS (.listplugin / .lp)
  if (['listplugin', 'lp', 'plugins'].includes(cmd)) {
    const pluginDir = config.pluginFolder || path.join(process.cwd(), 'plugins')
    const pluginsMap = getPlugins()
    const files = fs
      .readdirSync(pluginDir)
      .filter((f) => !f.startsWith('.') && /\.(m?js|cjs)$/i.test(f))
      .sort((a, b) => a.localeCompare(b))

    const rows = files.map((file, idx) => {
      const full = path.join(pluginDir, file)
      const sizeKb = (fs.statSync(full).size / 1024).toFixed(1)
      const loaded = pluginsMap.get(full)
      const cmdCount = loaded?.commands?.length || 0
      const statusBadge = loaded ? `✓ ${cmdCount} Cmds` : '✕ Unloaded'
      const num = String(idx + 1).padStart(2, '0')
      return `> ◈ *${num}.* \`${file}\` • ${sizeKb}KB (${statusBadge})`
    })

    return m.reply(
      [
        '⌘ *𝗜𝗡𝗦𝗧𝗔𝗟𝗟𝗘𝗗 𝗣𝗟𝗨𝗚𝗜𝗡𝗦 𝗥𝗘𝗚𝗜𝗦𝗧𝗥𝗬* ⌘',
        '',
        `> ✦ *Total Files:* ${files.length} Plugins`,
        `> ✦ *Active in Memory:* ${pluginsMap.size} Loaded`,
        '',
        ...rows,
        '',
        `▷ _Use *${usedPrefix}getplugin <name>* or *${usedPrefix}addplugin* to manage files._`
      ].join('\n')
    )
  }

  // 6. RELOAD PLUGIN (.reloadplugin / .rl)
  if (['reloadplugin', 'rl'].includes(cmd)) {
    const targetArg = args[0] ? resolvePluginFile(args[0])?.fileName || args[0] : null
    const stats = await reloadPlugins(targetArg)

    if (stats.failed > 0) {
      return m.reply(
        [
          '〘 ⚠ 〙 *𝗥𝗘𝗟𝗢𝗔𝗗 𝗖𝗢𝗠𝗣𝗟𝗘𝗧𝗘𝗗 𝗪𝗜𝗧𝗛 𝗘𝗥𝗥𝗢𝗥𝗦*',
          '',
          `> ✦ *Reloaded:* ${stats.reloaded}`,
          `> ✦ *Failed:* ${stats.failed}`,
          `> ◈ *Errors:* ${stats.errors.join(' | ')}`
        ].join('\n')
      )
    }

    return m.reply(
      [
        '〘 ✓ 〙 *𝗣𝗟𝗨𝗚𝗜𝗡𝗦 𝗥𝗘𝗟𝗢𝗔𝗗𝗘𝗗*',
        '',
        `> ✦ *Target:* ${targetArg ? `\`${targetArg}\`` : 'All Plugins'}`,
        `> ✦ *Loaded Successfully:* ${stats.reloaded} Module(s)`
      ].join('\n')
    )
  }
}

/**
 * Background hook that captures a .js document when the owner is in Interactive Upload Mode.
 */
handler.before = async (conn, m) => {
  const senderKey = m?.senderPn || m?.sender
  const session = pendingUploads.get(senderKey)
  if (!session || m.chat !== session.chat || m.fromMe) return false

  const rawText = String(m.text || '').trim().toLowerCase()
  if (rawText === 'cancel' || rawText === 'stop') {
    clearTimeout(session.timer)
    pendingUploads.delete(senderKey)
    await m.reply('〘 ✕ 〙 *Upload Cancelled*\n▷ _Interactive plugin upload session closed._')
    return true
  }

  const docMeta = extractDocumentMeta(m)
  if (!docMeta) return false

  clearTimeout(session.timer)
  pendingUploads.delete(senderKey)

  const targetFileName = session.customFileName || sanitizePluginFileName(docMeta.fileName)
  if (!targetFileName) {
    await m.reply('〘 ✕ 〙 *Invalid File*\n▷ _Please send a valid .js plugin file._')
    return true
  }

  await m.react?.('⏳').catch(() => {})
  const buffer = await downloadBufferFromTarget(conn, m)
  if (!buffer || !buffer.length) {
    await m.react?.('✕').catch(() => {})
    await m.reply('〘 ✕ 〙 *Download Error*\n▷ _Could not download the uploaded document._')
    return true
  }

  const result = await installVerifiedPlugin(buffer, targetFileName)
  await m.react?.(result.ok ? '✓' : '✕').catch(() => {})
  await m.reply(formatInstallResult(targetFileName, result))
  return true
}

handler.help = [
  'addplugin [name.js]',
  'checkplugin [name.js]',
  'getplugin <name>',
  'delplugin <name>',
  'listplugin',
  'reloadplugin [name]'
]
handler.tags = ['owner']
handler.command = [
  'addplugin',
  'saveplugin',
  'sp',
  'uploadplugin',
  'checkplugin',
  'testplugin',
  'cp',
  'getplugin',
  'gp',
  'dlplugin',
  'delplugin',
  'dp',
  'rmplugin',
  'listplugin',
  'lp',
  'plugins',
  'reloadplugin',
  'rl'
]
handler.owner = true

export default handler