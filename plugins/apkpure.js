import { createReadStream, rmSync } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  ApkError,
  MAX_BYTES,
  apkSearch,
  apkDownload,
  apkFetchFile,
  removeFile,
  freeDiskBytes,
  tempDir,
  formatBytes,
  formatSpeed,
  formatEta
} from '../lib/apkpure.js'
import { safeUnlink, tmpFile } from '../lib/downloader.js'
import logger from '../lib/print.js'
import { inspectXapk, unpackXapk } from '../lib/xapk.js'

const SESSION_TTL = 2 * 60 * 1000
const MAX_RESULTS = 7
const PROGRESS_INTERVAL = 4000
const LIST_MODE = 'auto'

const sessions = new Map()
const inflight = new Set()

const sessionKey = (m) => `${m.chat}:${m.sender}`

const clearSession = (key) => {
  const session = sessions.get(key)
  if (session?.timer) clearTimeout(session.timer)
  sessions.delete(key)
}

const pruneSessions = (now = Date.now()) => {
  for (const [key, session] of sessions) {
    if (!session || session.expiresAt <= now) clearSession(key)
  }
}

const armSession = (m, apps, extra = {}) => {
  const key = sessionKey(m)
  pruneSessions()
  clearSession(key)
  const now = Date.now()
  const timer = setTimeout(() => {
    clearSession(key)
  }, SESSION_TTL)
  if (typeof timer.unref === 'function') timer.unref()
  sessions.set(key, {
    apps,
    createdAt: now,
    expiresAt: now + SESSION_TTL,
    timer,
    query: extra.query || '',
    ...extra
  })
}

const getSession = (m) => {
  const key = sessionKey(m)
  const session = sessions.get(key)
  if (!session) return null
  if (session.expiresAt <= Date.now()) {
    clearSession(key)
    return null
  }
  return session
}

const numberFrom = (text) => {
  const match = /^(\d{1,2})$/u.exec(String(text || '').trim())
  return match ? Number(match[1]) : null
}

const isCancel = (text) => /^(cancel|batal|batalkan|batalin|stop|0)$/iu.test(String(text || '').trim())

const line = (text) => String(text || '').replace(/\s+/g, ' ').trim()

const clip = (text, max = 48) => {
  const value = line(text)
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

const quotedOption = (m) => ({ quoted: m.raw || m })

const appMeta = (app) => {
  const parts = []
  if (app.developer) parts.push(clip(app.developer, 26))
  if (app.version) parts.push(`v${clip(app.version, 16)}`)
  const size = app.sizeText || (app.sizeBytes ? formatBytes(app.sizeBytes) : '')
  if (size) parts.push(size)
  if (app.type) parts.push(app.type)
  return parts.join(' ✦ ') || app.packageName || 'unknown'
}

const listText = (query, apps) => {
  return [
    '⌘ *𝗔𝗣𝗞𝗣𝗨𝗥𝗘 𝗦𝗘𝗔𝗥𝗖𝗛* ⌘',
    '',
    `> ✦ *Query:* ${clip(query, 50)}`,
    `> ✦ *Results:* ${apps.length} Apps Found`,
    `> ✦ *Timeout:* 2 Minutes`,
    '',
    '▷ _Tap *Select App* below to download._'
  ].join('\n')
}

const listSections = (apps, idOf = (index) => String(index + 1)) => [
  {
    title: '✦ 𝗔𝗩𝗔𝗜𝗟𝗔𝗕𝗟𝗘 𝗔𝗣𝗣𝗦 ✦',
    rows: apps.map((app, index) => ({
      title: `◈ ${index + 1}. ${clip(app.title, 22)}`,
      description: clip(appMeta(app), 70),
      id: idOf(index)
    }))
  }
]

const dropStatus = async (conn, m, statusKey) => {
  if (!statusKey) return
  try {
    await conn.sendMessage(m.chat, { delete: statusKey })
  } catch {
    // keep the status message if it cannot be deleted
  }
}

const sendNativeList = async (conn, m, text, apps, usedPrefix, command) => {
  if (typeof conn.relayMessage !== 'function') throw new Error('relayMessage is not available')

  const sections = listSections(apps, (index) => `${usedPrefix}${command} ${index + 1}`)
  const message = {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: {
          header: { title: '༺ 𝗔𝗣𝗞𝗣𝗨𝗥𝗘 ༻', hasMediaAttachment: false },
          body: { text },
          footer: { text: `✦ Select an item (1-${apps.length}) • Type 0 to cancel` },
          nativeFlowMessage: {
            buttons: [
              {
                name: 'single_select',
                buttonParamsJson: JSON.stringify({ title: '⌘ Select App', sections })
              }
            ],
            messageParamsJson: ''
          }
        }
      }
    }
  }

  const options = { messageId: `3EB0${randomBytes(8).toString('hex').toUpperCase()}` }
  if (!m.isGroup) {
    options.additionalNodes = [
      {
        tag: 'biz',
        attrs: {},
        content: [
          {
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { v: '9', name: 'single_select' } }]
          }
        ]
      }
    ]
  }

  await conn.relayMessage(m.chat, message, options)
}

const sendList = async (m, query, apps, statusKey, conn, usedPrefix = '.', command = 'apk') => {
  const text = listText(query, apps)

  if (LIST_MODE === 'auto') {
    if (typeof m.replyList === 'function') {
      try {
        await m.replyList({
          text,
          buttonText: '⌘ Select App',
          footer: `✦ Select an item (1-${apps.length}) • Type 0 to cancel`,
          sections: listSections(apps)
        })
        await dropStatus(conn, m, statusKey)
        return
      } catch (err) {
        logger.debug(`APKPure replyList failed: ${err.message}`)
      }
    }

    try {
      await sendNativeList(conn, m, text, apps, usedPrefix, command)
      await dropStatus(conn, m, statusKey)
      return
    } catch (err) {
      logger.debug(`APKPure native list failed: ${err.message}`)
    }
  }

  await editStatus(conn, m, statusKey, text)
}

const friendlyError = (err) => {
  if (err instanceof ApkError) {
    switch (err.code) {
      case 'TOO_LARGE':
        return `File exceeds size limit (${formatBytes(err.size || 0)}). Max allowed is ${formatBytes(MAX_BYTES)}.`
      case 'NO_SPACE':
        return err.message || 'Server storage is full. Cannot download this file.'
      case 'FS_ERROR':
        return 'System write error. Temporary directory permission denied.'
      case 'NOT_FOUND':
        return 'No downloadable package found for this app right now.'
      case 'CLOUDFLARE':
        return 'Request blocked by Cloudflare protection. Please try again later.'
      case 'EXPIRED':
        return 'Download session expired before completion.'
      case 'TIMEOUT':
        return 'Connection timed out while waiting for server data.'
      case 'NETWORK':
        return 'Network instability detected during download.'
      case 'INCOMPLETE':
        return 'Data stream interrupted before file completion.'
      case 'EMPTY':
        return 'Server returned an empty (0 byte) file.'
      case 'NOT_ZIP':
        return 'Invalid package received (Corrupted APK/XAPK archive).'
      case 'RANGE':
        return 'Server does not support resuming this download.'
      case 'BAD_QUERY':
        return 'Please provide a valid application name to search.'
      case 'BAD_APP':
        return 'Selected application is no longer valid. Please search again.'
      case 'DETAIL_FAILED':
        return 'Failed to fetch application metadata from APKPure.'
      case 'SEARCH_FAILED':
        return 'Search request failed. Please try again shortly.'
      case 'HTTP_ERROR':
        return 'Server rejected the download request. Try again later.'
      default:
        return err.message
    }
  }
  return err?.message || 'An unexpected error occurred.'
}

const isRetryable = (err) =>
  err instanceof ApkError &&
  ['EXPIRED', 'TIMEOUT', 'NETWORK', 'INCOMPLETE', 'EMPTY', 'RANGE', 'CLOUDFLARE', 'HTTP_ERROR'].includes(
    err.code
  )

const editStatus = async (conn, m, statusKey, text) => {
  if (!statusKey) {
    await m.reply(text).catch(() => {})
    return
  }
  try {
    await conn.sendMessage(m.chat, { text, edit: statusKey })
  } catch {
    await m.reply(text).catch(() => {})
  }
}

const progressReporter = (conn, m, statusKey, appName) => {
  let lastAt = 0
  let lastText = ''
  let lastBytes = 0
  let lastSampleAt = Date.now()
  let speed = 0

  return async ({ received, total }) => {
    const now = Date.now()
    const elapsed = now - lastSampleAt
    if (elapsed >= 1000) {
      const delta = received - lastBytes
      if (delta >= 0) {
        const instant = (delta * 1000) / elapsed
        speed = speed > 0 ? speed * 0.6 + instant * 0.4 : instant
      }
      lastBytes = received
      lastSampleAt = now
    }

    const percent = total ? Math.min(100, Math.floor((received / total) * 100)) : null
    const remaining = total && speed > 0 ? (total - received) / speed : 0

    const barLen = 10
    const filled = percent !== null ? Math.round((percent / 100) * barLen) : 0
    const bar = percent !== null ? '▰'.repeat(filled) + '▱'.repeat(barLen - filled) : '▱'.repeat(barLen)

    const text = [
      '⌘ *𝗗𝗢𝗪𝗡𝗟𝗢𝗔𝗗𝗜𝗡𝗚* ⌘',
      '',
      `> ✦ *App:* ${appName}`,
      percent !== null ? `> ✦ *Progress:* ${bar} ${percent}%` : `> ✦ *Status:* Fetching stream...`,
      `> ✦ *Size:* ${formatBytes(received)}${total ? ` / ${formatBytes(total)}` : ''}`,
      speed > 0 ? `> ✦ *Speed:* ${formatSpeed(speed)}` : '',
      total && speed > 0 ? `> ✦ *ETA:* ${formatEta(remaining)}` : ''
    ]
      .filter(Boolean)
      .join('\n')

    if (text === lastText) return
    if (now - lastAt < PROGRESS_INTERVAL && percent !== 100) return
    lastAt = now
    lastText = text

    try {
      await conn.sendMessage(m.chat, { text, edit: statusKey })
    } catch (err) {
      logger.debug(`APKPure progress edit failed: ${err.message}`)
    }
  }
}

const sendApk = async (conn, m, result, app) => {
  const installNote =
    result.kind === 'xapk'
      ? 'XAPK Bundle • Requires an XAPK Installer.'
      : 'APK Package • Enable Unknown Sources to install.'

  const meta = [
    '⌘ *𝗔𝗣𝗞𝗣𝗨𝗥𝗘 𝗣𝗔𝗖𝗞𝗔𝗚𝗘* ⌘',
    '',
    `> ◈ *File:* ${line(result.fileName)}`,
    app?.title ? `> ◈ *App:* ${clip(app.title, 50)}` : '',
    app?.version ? `> ◈ *Version:* v${clip(app.version, 24)}` : '',
    `> ◈ *Size:* ${formatBytes(result.size)}`,
    `> ◈ *Format:* ${result.kind.toUpperCase()}`,
    '',
    `▷ _${installNote}_`
  ].filter(Boolean)

  const stream = createReadStream(result.file)
  stream.on('error', (err) => logger.warn(`APKPure file stream error: ${err.message}`))

  try {
    await conn.sendMessage(
      m.chat,
      {
        document: { stream },
        mimetype: result.kind === 'xapk' ? 'application/octet-stream' : result.mime,
        fileName: result.fileName,
        caption: meta.join('\n')
      },
      quotedOption(m)
    )
  } catch (err) {
    stream.destroy()
    throw err
  }
}

const WA_FILE_LIMIT = 2000 * 1024 * 1024 // WhatsApp documents max ~2 GB

const sendFileDoc = async (conn, m, { file, fileName, mime, caption }) => {
  const stream = createReadStream(file)
  stream.on('error', (err) => logger.warn(`APKPure file stream error: ${err.message}`))
  try {
    await conn.sendMessage(m.chat, { document: { stream }, mimetype: mime, fileName, caption }, quotedOption(m))
  } catch (err) {
    stream.destroy()
    throw err
  }
}

// XAPK with ONE base APK (+ optional OBB): send APK and OBB as separate files.
// XAPK with split APKs (config.*.apk): keep the bundle (needs an XAPK/SAI installer).
const sendPackage = async (conn, m, result, app) => {
  if (result.kind !== 'xapk') return sendApk(conn, m, result, app)

  let info = null
  try { info = await inspectXapk(result.file) } catch (err) {
    logger.warn(`APKPure xapk inspect failed: ${err.message}`)
    return sendApk(conn, m, result, app)
  }
  if (!info.single) return sendApk(conn, m, result, app)

  const need = info.base.usize + info.obbs.reduce((a, e) => a + e.usize, 0)
  const root = tempDir()
  if (freeDiskBytes(root) < need + 64 * 1024 * 1024) {
    logger.warn('APKPure: not enough disk to unpack XAPK, sending the bundle')
    return sendApk(conn, m, result, app)
  }

  const dir = path.join(root, `xapk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
  try {
    const files = await unpackXapk(result.file, info, dir)
    removeFile(result.file) // free the bundle before uploading
    const pkg = info.pkg || app?.pkg || 'app'
    const title = app?.title || info.manifest?.name || pkg
    const version = app?.version || info.manifest?.version_name || ''
    const total = files.length

    let i = 0
    for (const f of files) {
      i += 1
      if (f.size > WA_FILE_LIMIT) {
        await m.reply(`〘 ✕ 〙 *${f.fileName}* is ${formatBytes(f.size)}: over WhatsApp's 2 GB file limit, skipped.`).catch(() => {})
        continue
      }
      const lines = [
        `⌘ *${f.kind === 'apk' ? '𝗔𝗣𝗞' : '𝗢𝗕𝗕'} ${i}/${total}* ⌘`,
        '',
        `> ◈ *App:* ${clip(title, 50)}`,
        ...(version ? [`> ◈ *Version:* v${clip(version, 24)}`] : []),
        `> ◈ *File:* ${line(f.fileName)}`,
        `> ◈ *Size:* ${formatBytes(f.size)}`,
        ''
      ]
      if (f.kind === 'apk') {
        lines.push(total > 1 ? '▷ _Install this APK AFTER copying the OBB file(s)._' : '▷ _Enable Unknown Sources to install._')
      } else {
        lines.push(`▷ _Copy to_ *Android/obb/${pkg}/* _keeping the exact file name._`)
      }
      await sendFileDoc(conn, m, {
        file: f.file,
        fileName: f.fileName,
        mime: f.kind === 'apk' ? 'application/vnd.android.package-archive' : 'application/octet-stream',
        caption: lines.join('\n')
      })
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

const handleSelection = async (m, conn, session, number) => {
  const app = session.apps[number - 1]
  if (!app) {
    await m
      .reply(`〘 ✕ 〙 *Invalid Selection*\n▷ Please reply with a valid number between *1* and *${session.apps.length}*.`)
      .catch(() => {})
    return
  }

  const key = sessionKey(m)
  if (inflight.has(key)) {
    await m
      .reply('〘 ⏳ 〙 *Task in Progress*\n▷ A download is already running for you. Please wait until it finishes.')
      .catch(() => {})
    return
  }

  clearSession(key)
  inflight.add(key)

  const cleanTitle = clip(app.title, 45)
  const initText = [
    '⌘ *𝗣𝗥𝗘𝗣𝗔𝗥𝗜𝗡𝗚* ⌘',
    '',
    `> ✦ *App:* ${cleanTitle}`,
    '> ✦ *Status:* Initializing download...'
  ].join('\n')

  let statusKey = null

  try {
    const status = await m.reply(initText)
    statusKey = status?.key || null
  } catch {
    statusKey = null
  }

  const part = tmpFile('.part')
  let result = null

  try {
    const descriptor = await apkDownload(app, app.type || 'auto', 'latest')
    descriptor.app = app
    const onProgress = statusKey ? progressReporter(conn, m, statusKey, cleanTitle) : undefined

    result = await apkFetchFile(descriptor, part, MAX_BYTES, { onProgress })

    await editStatus(
      conn,
      m,
      statusKey,
      [
        '⌘ *𝗨𝗣𝗟𝗢𝗔𝗗𝗜𝗡𝗚* ⌘',
        '',
        `> ✦ *File:* ${clip(result.fileName, 45)}`,
        `> ✦ *Size:* ${formatBytes(result.size)}`,
        '> ✦ *Status:* Sending to WhatsApp...'
      ].join('\n')
    )

    await sendPackage(conn, m, result, app)

    await editStatus(
      conn,
      m,
      statusKey,
      `〘 ✓ 〙 *Download Complete*\n▷ *${clip(result.fileName, 55)}* (${formatBytes(result.size)})`
    )
  } catch (err) {
    logger.warn(`APKPure download failed: ${err.message}`)
    const message = friendlyError(err)
    const retryable = isRetryable(err)
    if (retryable) armSession(m, session.apps, { query: session.query })
    const suffix = retryable
      ? '\n\n▷ _Reply with the number again to retry, or pick another app._'
      : ''
    await editStatus(
      conn,
      m,
      statusKey,
      `〘 ✕ 〙 *𝗗𝗢𝗪𝗡𝗟𝗢𝗔𝗗 𝗙𝗔𝗜𝗟𝗘𝗗*\n\n> ◈ ${message}${suffix}`
    )
  } finally {
    inflight.delete(key)
    if (result?.file) removeFile(result.file)
    else safeUnlink(part)
  }
}

const handleSearch = async (m, conn, query, usedPrefix, command) => {
  const keyword = line(query || m.quoted?.text || '')
  if (!keyword) {
    await m
      .reply(
        [
          '⌘ *𝗨𝗦𝗔𝗚𝗘 𝗚𝗨𝗜𝗗𝗘* ⌘',
          '',
          `> ▷ *Command:* ${usedPrefix}${command} <app name>`,
          `> ▷ *Example:* ${usedPrefix}${command} WhatsApp`
        ].join('\n')
      )
      .catch(() => {})
    return
  }

  let status = null
  try {
    status = await m.reply(`✦ *Searching APKPure for:* _"${clip(keyword, 50)}"_...`)
  } catch {
    status = null
  }
  const statusKey = status?.key || null

  try {
    const apps = await apkSearch(keyword, MAX_RESULTS)
    armSession(m, apps, { query: keyword })
    await sendList(m, keyword, apps, statusKey, conn, usedPrefix, command)
  } catch (err) {
    logger.warn(`APKPure search failed: ${err.message}`)
    const message =
      err instanceof ApkError && err.code === 'NOT_FOUND'
        ? `〘 ✕ 〙 *No Results Found*\n▷ Could not find any apps matching _"${clip(keyword, 50)}"_.`
        : err instanceof ApkError && err.code === 'CLOUDFLARE'
          ? '〘 ⚠ 〙 *Server Busy*\n▷ APKPure is currently blocking requests. Please try again in a minute.'
          : `〘 ✕ 〙 *Search Error*\n▷ ${friendlyError(err)}`
    await editStatus(conn, m, statusKey, message)
  }
}

const unwrapMessage = (message) => {
  let current = message
  for (let i = 0; i < 4 && current; i += 1) {
    const inner =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.documentWithCaptionMessage?.message
    if (!inner) break
    current = inner
  }
  return current
}

const selectionFrom = (m) => {
  const rawMessage = (m.raw || m)?.message || m.message
  const message = unwrapMessage(rawMessage)
  if (!message) return null

  const rowId = message.listResponseMessage?.singleSelectReply?.selectedRowId
  if (rowId) return String(rowId)

  const buttonId =
    message.buttonsResponseMessage?.selectedButtonId || message.templateButtonReplyMessage?.selectedId
  if (buttonId) return String(buttonId)

  const params = message.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson
  if (params) {
    try {
      const parsed = JSON.parse(params)
      const id = parsed?.id ?? parsed?.selectedId ?? parsed?.rowId
      if (id) return String(id)
    } catch {
      // not JSON, ignore
    }
  }
  return null
}

const indexFromPayload = (payload, commands) => {
  if (payload == null) return null
  const text = String(payload).trim()
  if (!text) return null

  const direct = numberFrom(text)
  if (direct !== null) return direct > 0 ? direct : null

  let candidate = text
  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate)
      candidate = String(parsed?.id ?? parsed?.selectedId ?? parsed?.rowId ?? '')
    } catch {
      // keep raw
    }
  }

  const names = [...commands].join('|')
  const patterns = [
    /^(\d{1,2})$/u,
    new RegExp(`^(?:\\S*?(?:${names}))[\\s:_-]+(\\d{1,2})$`, 'iu')
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(candidate.trim())
    if (match) {
      const value = Number(match[1])
      if (Number.isFinite(value) && value > 0) return value
    }
  }
  return null
}

const SEARCH_COMMANDS = new Set(['apkpure', 'apk', 'apkdl', 'apksearch'])

let handler = async (m, { conn, command, args, usedPrefix }) => {
  const cmd = String(command || '').toLowerCase()

  if (SEARCH_COMMANDS.has(cmd)) {
    const query = Array.isArray(args) ? args.join(' ') : String(args ?? '')
    const session = getSession(m)
    const number = indexFromPayload(query, SEARCH_COMMANDS)
    if (session && number !== null) {
      await handleSelection(m, conn, session, number)
      return
    }
    if (session && !query) {
      await m
        .reply('〘 ◈ 〙 *Active Session*\n▷ Tap *Select App* on the list, reply with a number, or type a new app name.')
        .catch(() => {})
      return
    }
    await handleSearch(m, conn, query, usedPrefix || '.', cmd)
    return
  }

  const session = getSession(m)
  if (!session) return

  const rawText = String(m.text || '').trim()
  const selected = selectionFrom(m)
  const payload = selected || rawText || (m.quoted?.text || '')
  if (!payload) return

  if (isCancel(payload)) {
    clearSession(sessionKey(m))
    await m.reply('〘 ✓ 〙 *APKPure search session cancelled.*').catch(() => {})
    return
  }

  const number = indexFromPayload(payload, SEARCH_COMMANDS)
  if (number === null) {
    if (selected) {
      await m.reply('〘 ✕ 〙 *Invalid Option*\n▷ Please select a valid item from the list.').catch(() => {})
    }
    return
  }

  await handleSelection(m, conn, session, number)
}

handler.help = ['apk <app>', 'apkpure <app>']
handler.tags = ['downloader', 'tools']
handler.command = ['apkpure', 'apk', 'apkdl', 'apksearch']
handler.all = true
handler.cooldown = 5000

handler.before = async function (...args) {
  const [first, second] = args
  const sockFirst = typeof first?.sendMessage === 'function'
  const conn = sockFirst ? first : second?.conn
  const m = sockFirst ? second : first
  if (!conn || !m) return false

  const id = selectionFrom(m)
  if (!id) return false

  const number = indexFromPayload(id, SEARCH_COMMANDS)
  if (number === null) return false

  const key = sessionKey(m)
  const session = getSession(m)
  if (!session) {
    await m.reply('〘 ⌛ 〙 *Session Expired*\n▷ This search list has expired. Please search again.').catch(() => {})
    return true
  }

  clearSession(key)
  await handleSelection(m, conn, session, number)
  return true
}

export default handler