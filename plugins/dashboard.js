import express from 'express'
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  DisconnectReason,
  jidNormalizedUser
} from '@hiroosy/baileys-lite'
import config from '../config.js'
import logger from '../lib/print.js'
import * as mainHandler from '../handler.js'

const SESSIONS_ROOT = path.join(process.cwd(), 'sub-sessions')
const PUBLIC_DOMAIN = 'http://sazikibot.spcfy.eu'
const NODE_HOST = 'de17.spaceify.eu'

const RATE_LIMIT_WINDOW_MS = 2 * 60 * 1000
const RATE_LIMIT_MAX_REQ = 4
const PAIR_TIMEOUT_MS = 2 * 60 * 1000

const stateStore = (global.sazikiPairWeb ||= {
  app: null,
  server: null,
  port: null,
  mainConn: null,
  subBots: new Map(),
  rateLimits: new Map(),
  restored: false
})

const resolveDefaultPort = (customPort) => {
  const parsed = Number(customPort)
  if (Number.isFinite(parsed) && parsed > 0 && parsed < 65536) return parsed
  return Number(
    process.env.DASHBOARD_PORT ||
      process.env.SERVER_PORT ||
      process.env.PORT ||
      config.dashboardPort ||
      25400
  )
}

const cleanPhone = (input) => {
  const digits = String(input || '').replace(/\D/g, '')
  if (digits.length < 7 || digits.length > 15) return null
  return digits
}

const maskPhone = (phone) => {
  const str = String(phone || '')
  if (str.length <= 6) return `+${str}`
  return `+${str.slice(0, 4)}••••${str.slice(-3)}`
}

const formatPairCode = (code) => {
  const clean = String(code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase()
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean
}

const checkRateLimit = (ip) => {
  const now = Date.now()
  const entry = stateStore.rateLimits.get(ip)
  if (!entry || entry.resetAt <= now) {
    stateStore.rateLimits.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS })
    return { allowed: true }
  }
  if (entry.count >= RATE_LIMIT_MAX_REQ) {
    const waitSec = Math.ceil((entry.resetAt - now) / 1000)
    return { allowed: false, waitSec }
  }
  entry.count += 1
  return { allowed: true }
}

const unwrapMessage = (msg) => {
  let current = msg
  for (let i = 0; i < 4 && current; i++) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message?.protocolMessage?.editedMessage
    if (!next) break
    current = next
  }
  return current
}

const extractText = (message) => {
  if (!message) return ''
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.buttonsResponseMessage?.selectedButtonId ||
    message.listResponseMessage?.singleSelectReply?.selectedRowId ||
    message.templateButtonReplyMessage?.selectedId ||
    ''
  )
}

const smsg = (sock, raw) => {
  if (!raw) return null
  if (typeof mainHandler.smsg === 'function') {
    try {
      return mainHandler.smsg(sock, raw)
    } catch {}
  }

  const key = raw.key || {}
  const chat = jidNormalizedUser(key.remoteJid || '')
  const isGroup = chat.endsWith('@g.us')
  const sender = jidNormalizedUser(
    key.fromMe ? sock.user?.id : isGroup ? key.participant : key.remoteJid
  )
  const message = unwrapMessage(raw.message)
  const mtype = message ? Object.keys(message)[0] : ''
  const content = message?.[mtype] || {}
  const text = extractText(message)
  const contextInfo = content?.contextInfo || {}
  const mentionedJid = Array.isArray(contextInfo.mentionedJid) ? contextInfo.mentionedJid : []

  let quoted = null
  if (contextInfo.quotedMessage) {
    const qMsg = unwrapMessage(contextInfo.quotedMessage)
    const qType = qMsg ? Object.keys(qMsg)[0] : ''
    const qContent = qMsg?.[qType] || {}
    quoted = {
      key: {
        remoteJid: chat,
        fromMe: contextInfo.participant === jidNormalizedUser(sock.user?.id),
        id: contextInfo.stanzaId,
        participant: contextInfo.participant
      },
      message: qMsg,
      mtype: qType,
      msg: qContent,
      text: extractText(qMsg),
      sender: jidNormalizedUser(contextInfo.participant || chat)
    }
  }

  return Object.assign(raw, {
    raw,
    key,
    id: key.id,
    chat,
    fromMe: Boolean(key.fromMe),
    isGroup,
    sender,
    pushName: raw.pushName || 'User',
    message,
    mtype,
    msg: content,
    text,
    body: text,
    mentionedJid,
    quoted,
    reply: (txt, options = {}) =>
      sock.sendMessage(
        chat,
        typeof txt === 'string' ? { text: txt, ...options } : txt,
        { quoted: raw, ...options }
      ),
    react: (emoji) =>
      sock.sendMessage(chat, {
        react: { text: emoji, key }
      })
  })
}

const augmentSubSocket = (subSock) => {
  const ref = stateStore.mainConn
  if (!ref) return subSock

  const helperKeys = ['sendButton', 'resize', 'replyList', 'downloadMediaMessage', 'getName']
  for (const fn of helperKeys) {
    if (typeof ref[fn] === 'function' && typeof subSock[fn] !== 'function') {
      subSock[fn] = ref[fn].bind(subSock)
    }
  }
  return subSock
}

const removeSessionFolder = (phone) => {
  const dir = path.join(SESSIONS_ROOT, phone)
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  } catch {}
}

const stopSubBot = async (phone, deleteCreds = true) => {
  const entry = stateStore.subBots.get(phone)
  if (entry) {
    entry.closed = true
    if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer)
    try {
      if (deleteCreds) await entry.sock?.logout?.()
      else entry.sock?.end?.()
    } catch {}
    try {
      entry.sock?.ws?.close?.()
    } catch {}
    stateStore.subBots.delete(phone)
  }
  if (deleteCreds) removeSessionFolder(phone)
}

const startSubBot = async (phone, { isRestore = false } = {}) => {
  const existing = stateStore.subBots.get(phone)
  if (existing && existing.status === 'connected' && !existing.closed) {
    return { status: 'connected', code: null, phone }
  }
  if (existing) {
    await stopSubBot(phone, !isRestore)
  }

  const sessionDir = path.join(SESSIONS_ROOT, phone)
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true })

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir)
  const { version } = await fetchLatestBaileysVersion().catch(() => ({
    version: [2, 3000, 1015901307]
  }))

  const silentLogger = pino({ level: 'silent' })
  const subSock = augmentSubSocket(
    makeWASocket({
      version,
      logger: silentLogger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentLogger)
      },
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true,
      generateHighQualityLinkPreview: true,
      syncFullHistory: false
    })
  )

  const botEntry = {
    phone,
    sock: subSock,
    status: state.creds.registered ? 'connecting' : 'awaiting_pair',
    code: null,
    createdAt: Date.now(),
    connectedAt: null,
    user: null,
    closed: false,
    timeoutTimer: null
  }
  stateStore.subBots.set(phone, botEntry)

  if (!state.creds.registered && !isRestore) {
    botEntry.timeoutTimer = setTimeout(() => {
      if (botEntry.status !== 'connected') {
        logger.info(`[PairWeb] Pairing timed out for +${phone}`)
        stopSubBot(phone, true).catch(() => {})
      }
    }, PAIR_TIMEOUT_MS)
    botEntry.timeoutTimer.unref?.()
  }

  subSock.ev.on('creds.update', saveCreds)

  subSock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update
    if (botEntry.closed) return

    if (connection === 'open') {
      if (botEntry.timeoutTimer) {
        clearTimeout(botEntry.timeoutTimer)
        botEntry.timeoutTimer = null
      }
      botEntry.status = 'connected'
      botEntry.connectedAt = Date.now()
      botEntry.user = {
        id: jidNormalizedUser(subSock.user?.id || `${phone}@s.whatsapp.net`),
        name: subSock.user?.name || subSock.user?.verifiedName || `Node-${phone.slice(-4)}`
      }
      logger.info(`[PairWeb] Sub-bot connected: +${phone}`)
    }

    if (connection === 'close') {
      const code =
        lastDisconnect?.error?.output?.statusCode ||
        lastDisconnect?.error?.statusCode ||
        0

      const loggedOut = code === DisconnectReason.loggedOut || code === 401 || code === 403
      if (loggedOut || (!state.creds.registered && botEntry.status === 'awaiting_pair')) {
        logger.info(`[PairWeb] Sub-bot session ended (+${phone}, code=${code})`)
        botEntry.status = 'disconnected'
        await stopSubBot(phone, true)
      } else if (!botEntry.closed) {
        logger.info(`[PairWeb] Reconnecting sub-bot +${phone} (code=${code})...`)
        setTimeout(() => {
          if (!botEntry.closed) startSubBot(phone, { isRestore: true }).catch(() => {})
        }, 4000).unref?.()
      }
    }
  })

  subSock.ev.on('messages.upsert', async (upsert) => {
    if (upsert.type !== 'notify') return
    const dispatch =
      mainHandler.handleMessage || mainHandler.handler || mainHandler.default

    if (typeof dispatch !== 'function') return

    for (const rawMsg of upsert.messages || []) {
      if (!rawMsg?.message) continue
      if (rawMsg.key?.remoteJid === 'status@broadcast') continue

      try {
        const m = smsg(subSock, rawMsg)
        await dispatch(subSock, m, upsert)
      } catch (err) {
        logger.debug(`[PairWeb] Sub-bot (+${phone}) message error: ${err.message}`)
      }
    }
  })

  if (!state.creds.registered && !isRestore) {
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const rawCode = await subSock.requestPairingCode(phone)
    botEntry.code = formatPairCode(rawCode)
  }

  return {
    status: botEntry.status,
    code: botEntry.code,
    phone
  }
}

const restoreExistingSessions = async () => {
  if (stateStore.restored) return
  stateStore.restored = true
  if (!fs.existsSync(SESSIONS_ROOT)) return

  const dirs = fs.readdirSync(SESSIONS_ROOT)
  for (const folder of dirs) {
    const credsFile = path.join(SESSIONS_ROOT, folder, 'creds.json')
    const phone = cleanPhone(folder)
    if (phone && fs.existsSync(credsFile)) {
      logger.info(`[PairWeb] Restoring saved sub-bot session: +${phone}`)
      startSubBot(phone, { isRestore: true }).catch((err) =>
        logger.warn(`[PairWeb] Restore failed for +${phone}: ${err.message}`)
      )
    }
  }
}

const renderDashboardHtml = () => {
  const botName = config.botName || 'Saziki'
  return `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${botName} Cloud • Sub-Bot Telemetry & Pairing Console</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg-outer: #050608;
      --bg-shell: #0b0d12;
      --bg-card: #12151d;
      --bg-card-hover: #171b26;
      --border: rgba(255, 255, 255, 0.06);
      --border-bright: rgba(255, 255, 255, 0.12);
      --lime: #a3e635;
      --lime-glow: rgba(163, 230, 53, 0.22);
      --emerald: #10b981;
      --lavender: #c084fc;
      --amber: #f59e0b;
      --danger: #ef4444;
      --text: #f8fafc;
      --muted: #8b95a5;
      --dim: #525b6c;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      min-height: 100vh;
      background: radial-gradient(circle at 15% 10%, rgba(163, 230, 53, 0.06), transparent 40%),
                  radial-gradient(circle at 85% 85%, rgba(192, 132, 252, 0.07), transparent 45%),
                  var(--bg-outer);
      color: var(--text);
      font-family: 'Plus Jakarta Sans', sans-serif;
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 20px;
    }

    .app-shell {
      width: 100%;
      max-width: 1360px;
      background: var(--bg-shell);
      border: 1px solid var(--border-bright);
      border-radius: 28px;
      display: grid;
      grid-template-columns: 78px 1fr;
      overflow: hidden;
      box-shadow: 0 35px 90px rgba(0, 0, 0, 0.75);
    }

    /* Left Icon Rail Sidebar */
    .sidebar {
      background: #080a0e;
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 26px 0;
      gap: 28px;
    }

    .brand-logo {
      width: 42px;
      height: 42px;
      border-radius: 14px;
      background: linear-gradient(135deg, var(--lime), #4d7c0f);
      color: #050608;
      font-weight: 800;
      font-size: 1.35rem;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 0 24px var(--lime-glow);
    }

    .rail-nav {
      display: flex;
      flex-direction: column;
      gap: 14px;
      margin-top: 20px;
    }

    .rail-btn {
      width: 44px;
      height: 44px;
      border-radius: 50%;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--muted);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: 0.22s;
    }

    .rail-btn.active {
      background: #ffffff;
      color: #080a0e;
      border-color: #ffffff;
      box-shadow: 0 6px 20px rgba(255, 255, 255, 0.2);
    }

    .rail-btn:hover:not(.active) {
      border-color: var(--border-bright);
      color: var(--text);
      background: rgba(255, 255, 255, 0.04);
    }

    /* Main Workspace */
    .workspace {
      padding: 26px 34px 34px;
      display: flex;
      flex-direction: column;
      gap: 24px;
    }

    /* Top Bar */
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
    }

    .nav-links {
      display: flex;
      gap: 28px;
      list-style: none;
    }

    .nav-links li {
      font-size: 0.88rem;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
      position: relative;
      transition: 0.2s;
    }

    .nav-links li.active {
      color: var(--text);
    }

    .nav-links li.active::after {
      content: '';
      position: absolute;
      bottom: -8px;
      left: 50%;
      transform: translateX(-50%);
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--lime);
      box-shadow: 0 0 8px var(--lime);
    }

    .profile-pill {
      display: flex;
      align-items: center;
      gap: 12px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      padding: 6px 14px 6px 8px;
      border-radius: 999px;
    }

    .avatar {
      width: 32px;
      height: 32px;
      border-radius: 50%;
      background: linear-gradient(135deg, #a3e635, #10b981);
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      color: #050608;
      font-size: 0.82rem;
    }

    .profile-meta {
      display: flex;
      flex-direction: column;
      line-height: 1.2;
    }

    .profile-meta span:first-child { font-size: 0.8rem; font-weight: 700; }
    .profile-meta span:last-child { font-size: 0.7rem; color: var(--muted); }

    /* Subheader */
    .hero-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      flex-wrap: wrap;
      gap: 16px;
    }

    .hero-title h1 {
      font-size: 1.75rem;
      font-weight: 700;
      letter-spacing: -0.4px;
    }

    .hero-title h1 span {
      background: linear-gradient(90deg, var(--lime), #c084fc);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }

    .hero-title p {
      color: var(--muted);
      font-size: 0.85rem;
      margin-top: 4px;
    }

    .hero-actions {
      display: flex;
      gap: 10px;
      align-items: center;
    }

    .pill-badge {
      background: var(--bg-card);
      border: 1px solid var(--border-bright);
      color: var(--text);
      font-size: 0.78rem;
      font-weight: 600;
      padding: 9px 16px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--lime);
      box-shadow: 0 0 10px var(--lime);
    }

    /* Bento Grid */
    .bento-grid {
      display: grid;
      grid-template-columns: 2.15fr 1fr;
      gap: 20px;
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 22px;
      padding: 22px;
      position: relative;
      overflow: hidden;
    }

    /* Main Pairing + Telemetry Card */
    .main-bento {
      display: grid;
      grid-template-columns: 210px 1fr;
      gap: 24px;
      background: radial-gradient(circle at 75% 70%, rgba(163, 230, 53, 0.08), transparent 55%),
                  var(--bg-card);
    }

    .metrics-col {
      border-right: 1px solid var(--border);
      padding-right: 20px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }

    .metric-block {
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
    }

    .metric-block:first-child { padding-top: 0; }
    .metric-block:nth-last-child(2) { border-bottom: none; }

    .metric-label {
      font-size: 0.68rem;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: var(--muted);
      margin-bottom: 4px;
    }

    .metric-val {
      font-size: 1.55rem;
      font-weight: 800;
      color: var(--text);
    }

    .metric-sub {
      font-size: 0.8rem;
      font-weight: 700;
      color: var(--lime);
    }

    .lime-pill-btn {
      background: var(--lime);
      color: #060809;
      border: none;
      border-radius: 999px;
      padding: 11px 16px;
      font-size: 0.8rem;
      font-weight: 800;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      transition: 0.2s;
      box-shadow: 0 8px 24px var(--lime-glow);
      margin-top: 8px;
    }

    .lime-pill-btn:hover:not(:disabled) {
      transform: translateY(-2px);
      filter: brightness(1.06);
    }

    .lime-pill-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    /* Right side of Main Bento: Pairing Console */
    .console-col {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      position: relative;
    }

    .console-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 14px;
    }

    .console-header h3 {
      font-size: 1rem;
      font-weight: 700;
    }

    .pair-form {
      background: rgba(8, 10, 14, 0.65);
      border: 1px solid var(--border-bright);
      border-radius: 18px;
      padding: 18px;
      z-index: 2;
    }

    .input-row {
      display: flex;
      gap: 10px;
      margin-top: 8px;
    }

    .phone-field {
      flex: 1;
      background: #0b0d12;
      border: 1px solid var(--border-bright);
      border-radius: 12px;
      padding: 13px 16px;
      color: var(--text);
      font-family: 'JetBrains Mono', monospace;
      font-size: 0.95rem;
      outline: none;
      transition: 0.2s;
    }

    .phone-field:focus {
      border-color: var(--lime);
      box-shadow: 0 0 0 3px var(--lime-glow);
    }

    /* Floating White Code Card (Like the $8,420.04 tooltip in Image 1) */
    .code-popover {
      display: none;
      margin-top: 16px;
      background: #ffffff;
      color: #080a0e;
      border-radius: 16px;
      padding: 16px 20px;
      box-shadow: 0 18px 45px rgba(0, 0, 0, 0.55);
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }

    .code-popover .tag {
      font-size: 0.7rem;
      font-weight: 800;
      text-transform: uppercase;
      color: #4b5563;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .code-digits {
      font-family: 'JetBrains Mono', monospace;
      font-size: 1.55rem;
      font-weight: 800;
      letter-spacing: 3px;
      color: #050608;
      margin-top: 2px;
    }

    .copy-chip {
      background: #0b0d12;
      color: #ffffff;
      border: none;
      border-radius: 10px;
      padding: 10px 16px;
      font-size: 0.78rem;
      font-weight: 700;
      cursor: pointer;
      transition: 0.2s;
    }

    .copy-chip:hover { background: #1f2430; }

    .status-banner {
      margin-top: 12px;
      font-size: 0.82rem;
      font-weight: 600;
      color: var(--muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .disconnect-link {
      display: none;
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.35);
      color: #fca5a5;
      padding: 5px 12px;
      border-radius: 8px;
      font-size: 0.75rem;
      font-weight: 700;
      cursor: pointer;
    }

    .chart-wrap {
      margin-top: 14px;
      height: 115px;
      width: 100%;
      position: relative;
    }

    /* Right Column Stack: Gauge + 2 Mini Cards */
    .right-stack {
      display: flex;
      flex-direction: column;
      gap: 18px;
    }

    .gauge-card {
      background: radial-gradient(circle at 80% 50%, rgba(163, 230, 53, 0.14), transparent 65%),
                  var(--bg-card);
      display: flex;
      justify-content: space-between;
      align-items: center;
      min-height: 185px;
    }

    .gauge-info h4 {
      font-size: 0.88rem;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 18px;
    }

    .gauge-info .big-score {
      font-size: 2.3rem;
      font-weight: 800;
      line-height: 1;
      margin-bottom: 6px;
    }

    .gauge-info p {
      font-size: 0.75rem;
      color: var(--muted);
    }

    .mini-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }

    .mini-card {
      padding: 18px;
      border-radius: 20px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      min-height: 135px;
    }

    .mini-top {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .coin-icon {
      width: 34px;
      height: 34px;
      border-radius: 50%;
      background: rgba(245, 158, 11, 0.15);
      color: var(--amber);
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 0.9rem;
    }

    .mini-val {
      font-size: 1.3rem;
      font-weight: 800;
      margin-top: 12px;
    }

    .mini-delta {
      font-size: 0.72rem;
      font-weight: 700;
      color: var(--emerald);
      margin-top: 3px;
    }

    /* Bottom Row: Active Sessions Table + Promo Card */
    .bottom-bento {
      display: grid;
      grid-template-columns: 2.15fr 1fr;
      gap: 20px;
    }

    .table-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
    }

    .table-header h3 { font-size: 1.05rem; font-weight: 700; }

    .nodes-table {
      width: 100%;
      border-collapse: collapse;
    }

    .nodes-table th {
      text-align: left;
      font-size: 0.68rem;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: var(--dim);
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }

    .nodes-table td {
      padding: 13px 0;
      font-size: 0.84rem;
      border-bottom: 1px solid rgba(255, 255, 255, 0.03);
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 11px;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 700;
    }

    .status-pill.ok {
      background: rgba(16, 185, 129, 0.14);
      color: #34d399;
    }

    .status-pill.pending {
      background: rgba(245, 158, 11, 0.14);
      color: #fbbf24;
    }

    .promo-card {
      background: radial-gradient(circle at 85% 35%, rgba(163, 230, 53, 0.2), transparent 60%),
                  linear-gradient(160deg, #141822 0%, #0c0e14 100%);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }

    .promo-card h3 {
      font-size: 1.35rem;
      font-weight: 800;
      line-height: 1.25;
      max-width: 220px;
    }

    .steps-list {
      margin-top: 12px;
      font-size: 0.78rem;
      color: var(--muted);
      line-height: 1.75;
    }

    .steps-list b { color: var(--text); }

    @media (max-width: 1080px) {
      .bento-grid, .bottom-bento { grid-template-columns: 1fr; }
      .main-bento { grid-template-columns: 1fr; }
      .metrics-col { border-right: none; border-bottom: 1px solid var(--border); padding-right: 0; padding-bottom: 16px; }
    }

    @media (max-width: 720px) {
      .app-shell { grid-template-columns: 1fr; }
      .sidebar { display: none; }
      .workspace { padding: 20px; }
      .input-row { flex-direction: column; }
    }
  </style>
</head>
<body>
  <div class="app-shell">
    <!-- Left Icon Rail -->
    <aside class="sidebar">
      <div class="brand-logo">S.</div>
      <div class="rail-nav">
        <button class="rail-btn active" title="Dashboard">
          <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z"/></svg>
        </button>
        <button class="rail-btn" title="Telemetry" onclick="document.getElementById('phoneInput').focus()">
          <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
        </button>
        <button class="rail-btn" title="Connected Nodes">
          <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
        </button>
      </div>
    </aside>

    <!-- Main Content -->
    <main class="workspace">
      <!-- Top Navigation -->
      <header class="topbar">
        <ul class="nav-links">
          <li class="active">Dashboard</li>
          <li>Sub-Bot Nodes</li>
          <li>Telemetry</li>
          <li>VoIP Engine</li>
          <li>Protocol</li>
        </ul>
        <div class="profile-pill">
          <div class="avatar">SZ</div>
          <div class="profile-meta">
            <span>${botName} Core Engine</span>
            <span id="hostLabel">${NODE_HOST}</span>
          </div>
        </div>
      </header>

      <!-- Welcome Row -->
      <section class="hero-row">
        <div class="hero-title">
          <h1>Welcome back, <span>Operator</span></h1>
          <p>Deploy your WhatsApp number as an autonomous sub-bot powered by ${botName} plugins.</p>
        </div>
        <div class="hero-actions">
          <div class="pill-badge">
            <span class="live-dot"></span>
            <span>Uptime: <b id="uptimeBadge">0h 0m</b></span>
          </div>
          <div class="pill-badge" onclick="document.getElementById('phoneInput').focus()" style="cursor:pointer;">
            <span>Deploy New Node</span>
            <span style="color:var(--lime);font-weight:800;">+</span>
          </div>
        </div>
      </section>

      <!-- Top Bento Row -->
      <section class="bento-grid">
        <!-- Main Pairing & Telemetry Card -->
        <div class="card main-bento">
          <div class="metrics-col">
            <div class="metric-block">
              <div class="metric-label">Active Sub-Bots</div>
              <div class="metric-val" id="statConnected">0</div>
            </div>
            <div class="metric-block">
              <div class="metric-label">Engine Status</div>
              <div class="metric-sub">+ 100% Online</div>
            </div>
            <div class="metric-block">
              <div class="metric-label">Loaded Plugins</div>
              <div class="metric-val" style="font-size:1.2rem;" id="statPlugins">--</div>
            </div>
            <div class="metric-block">
              <div class="metric-label">Node Memory</div>
              <div class="metric-val" style="font-size:1.2rem;" id="statRam">-- MB</div>
            </div>
            <button class="lime-pill-btn" onclick="document.getElementById('phoneInput').focus()">
              <span>⚡ Link Phone</span>
            </button>
          </div>

          <div class="console-col">
            <div>
              <div class="console-header">
                <h3>Instant Pairing Console</h3>
                <span style="font-size:0.75rem;color:var(--muted);">8-Digit Handshake</span>
              </div>

              <div class="pair-form">
                <div class="metric-label">WhatsApp Phone Number (With Country Code)</div>
                <div class="input-row">
                  <input id="phoneInput" class="phone-field" type="tel" placeholder="e.g. 212600000000" autocomplete="off" />
                  <button id="pairBtn" class="lime-pill-btn" style="margin-top:0;padding:0 22px;" onclick="requestPairing()">
                    Generate Code
                  </button>
                </div>

                <!-- Floating White Tooltip Card for Pairing Code -->
                <div id="codePopover" class="code-popover">
                  <div>
                    <div class="tag"><span class="live-dot" style="background:#10b981;"></span> PAIRING CODE READY</div>
                    <div id="pairCodeText" class="code-digits">XXXX-XXXX</div>
                  </div>
                  <button class="copy-chip" onclick="copyPairCode()">Copy Code</button>
                </div>

                <div class="status-banner">
                  <span id="statusMessage">Enter your number above to request a link code.</span>
                  <button id="disconnectBtn" class="disconnect-link" onclick="disconnectNode()">Disconnect Node</button>
                </div>
              </div>
            </div>

            <!-- Decorative Spline Telemetry Graph -->
            <div class="chart-wrap">
              <svg viewBox="0 0 500 110" width="100%" height="100%" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="limeGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#a3e635" stop-opacity="0.32"/>
                    <stop offset="100%" stop-color="#a3e635" stop-opacity="0.0"/>
                  </linearGradient>
                </defs>
                <path d="M0,90 L70,90 L110,55 L180,55 L230,72 L290,25 L360,25 L410,45 L500,18 L500,110 L0,110 Z" fill="url(#limeGrad)"/>
                <path d="M0,90 L70,90 L110,55 L180,55 L230,72 L290,25 L360,25 L410,45 L500,18" fill="none" stroke="#a3e635" stroke-width="2.5"/>
                <circle cx="290" cy="25" r="4.5" fill="#ffffff" stroke="#a3e635" stroke-width="2.5"/>
                <circle cx="500" cy="18" r="4" fill="#a3e635"/>
              </svg>
            </div>
          </div>
        </div>

        <!-- Right Column: Radial Gauge + 2 Mini Cards -->
        <div class="right-stack">
          <div class="card gauge-card">
            <div class="gauge-info">
              <h4>System Resource Health</h4>
              <div class="big-score" id="gaugeScore">94%</div>
              <p>Optimal cluster performance</p>
            </div>
            <svg width="135" height="135" viewBox="0 0 120 120">
              <circle cx="60" cy="60" r="46" fill="none" stroke="rgba(255,255,255,0.07)" stroke-width="10" stroke-dasharray="200 300" stroke-dashoffset="-35" stroke-linecap="round"/>
              <circle id="gaugeArc" cx="60" cy="60" r="46" fill="none" stroke="#a3e635" stroke-width="10" stroke-dasharray="165 300" stroke-dashoffset="-35" stroke-linecap="round"/>
              <text x="60" y="65" text-anchor="middle" fill="#ffffff" font-size="18" font-weight="800" id="gaugeText">RAM</text>
            </svg>
          </div>

          <div class="mini-grid">
            <div class="mini-card">
              <div class="mini-top">
                <div class="coin-icon">⚡</div>
                <div>
                  <div style="font-size:0.82rem;font-weight:700;">Baileys-Lite</div>
                  <div style="font-size:0.68rem;color:var(--muted);">Protocol Engine</div>
                </div>
              </div>
              <div>
                <div class="mini-val">WebRTC</div>
                <div class="mini-delta">+ VoIP & Native Flow</div>
              </div>
            </div>

            <div class="mini-card">
              <div class="mini-top">
                <div class="coin-icon" style="background:rgba(192,132,252,0.15);color:var(--lavender);">⌘</div>
                <div>
                  <div style="font-size:0.82rem;font-weight:700;">Total Sessions</div>
                  <div style="font-size:0.68rem;color:var(--muted);">Active & Pending</div>
                </div>
              </div>
              <div>
                <div class="mini-val" id="statTotalSessions">0 Nodes</div>
                <div class="mini-delta">+ Auto-Reconnect Ready</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Bottom Bento Row -->
      <section class="bottom-bento">
        <div class="card">
          <div class="table-header">
            <h3>Active Sub-Bot Nodes</h3>
            <span style="font-size:0.75rem;color:var(--muted);">Live Session Registry</span>
          </div>
          <table class="nodes-table">
            <thead>
              <tr>
                <th>Node Identity</th>
                <th>Phone (Masked)</th>
                <th>Session Uptime</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody id="nodesTableBody">
              <tr>
                <td colspan="4" style="color:var(--muted);text-align:center;padding:24px 0;">No active sub-bot sessions yet. Link your number above to deploy.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="card promo-card">
          <div>
            <h3>Jump start your ${botName} node</h3>
            <div class="steps-list">
              <b>1.</b> Enter your number with country code.<br/>
              <b>2.</b> Open WhatsApp ➔ <b>Linked Devices</b>.<br/>
              <b>3.</b> Tap <b>Link with phone number instead</b> and enter the 8-digit code.
            </div>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:16px;">
            <span style="font-size:0.72rem;color:var(--muted);">Zero-lag shared command execution</span>
            <span style="background:var(--lime);color:#050608;font-weight:800;padding:4px 10px;border-radius:8px;font-size:0.75rem;">v2.5</span>
          </div>
        </div>
      </section>
    </main>
  </div>

  <script>
    let currentPhone = '';
    let pollTimer = null;

    async function fetchTelemetry() {
      try {
        const res = await fetch('/api/stats');
        const data = await res.json();
        if (!data.ok) return;

        document.getElementById('statConnected').innerText = data.connected;
        document.getElementById('statTotalSessions').innerText = data.totalSessions + ' Nodes';
        document.getElementById('statPlugins').innerText = data.plugins + ' Modules';
        document.getElementById('statRam').innerText = data.ramMb + ' MB';
        document.getElementById('uptimeBadge').innerText = data.uptimeFormatted;

        const health = Math.max(10, 100 - data.ramPercent);
        document.getElementById('gaugeScore').innerText = health + '%';
        document.getElementById('gaugeText').innerText = data.ramPercent + '%';

        const tbody = document.getElementById('nodesTableBody');
        if (!data.nodes || !data.nodes.length) {
          tbody.innerHTML = '<tr><td colspan="4" style="color:var(--muted);text-align:center;padding:24px 0;">No active sub-bot sessions yet. Link your number above to deploy.</td></tr>';
        } else {
          tbody.innerHTML = data.nodes.map((n) => {
            const isOk = n.status === 'connected';
            const pillClass = isOk ? 'ok' : 'pending';
            const pillLabel = isOk ? '● Connected' : '● Awaiting Pair';
            return \`<tr>
              <td style="font-weight:700;">\${n.name}</td>
              <td style="font-family:'JetBrains Mono',monospace;color:var(--muted);">\${n.maskedPhone}</td>
              <td style="color:var(--muted);">\${n.uptime}</td>
              <td><span class="status-pill \${pillClass}">\${pillLabel}</span></td>
            </tr>\`;
          }).join('');
        }
      } catch {}
    }

    fetchTelemetry();
    setInterval(fetchTelemetry, 5000);

    function setBanner(msg, color = 'var(--muted)') {
      const el = document.getElementById('statusMessage');
      el.style.color = color;
      el.innerText = msg;
    }

    async function requestPairing() {
      const raw = document.getElementById('phoneInput').value.trim();
      const phone = raw.replace(/\\D/g, '');
      if (phone.length < 7 || phone.length > 15) {
        setBanner('Please enter a valid phone number with country code (7-15 digits).', '#fca5a5');
        return;
      }

      currentPhone = phone;
      const btn = document.getElementById('pairBtn');
      btn.disabled = true;
      btn.innerText = 'Deploying...';
      setBanner('Initializing isolated Baileys socket & requesting pairing code...', '#fcd34d');

      try {
        const res = await fetch('/api/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone })
        });
        const data = await res.json();

        if (!data.ok) {
          setBanner(data.error || 'Failed to generate pairing code.', '#fca5a5');
          return;
        }

        if (data.status === 'connected') {
          document.getElementById('codePopover').style.display = 'none';
          document.getElementById('disconnectBtn').style.display = 'inline-block';
          setBanner('This number is already linked and running as an active Sub-Bot!', '#a3e635');
          fetchTelemetry();
        } else if (data.code) {
          document.getElementById('codePopover').style.display = 'flex';
          document.getElementById('pairCodeText').innerText = data.code;
          document.getElementById('disconnectBtn').style.display = 'inline-block';
          setBanner('Awaiting code confirmation on your WhatsApp mobile app...', '#60a5fa');
          startStatusPolling(phone);
          fetchTelemetry();
        }
      } catch {
        setBanner('Network error while contacting the pairing server.', '#fca5a5');
      } finally {
        btn.disabled = false;
        btn.innerText = 'Generate Code';
      }
    }

    function copyPairCode() {
      const rawCode = document.getElementById('pairCodeText').innerText.replace('-', '').trim();
      navigator.clipboard.writeText(rawCode);
      setBanner('Pairing code copied to clipboard! Paste it inside WhatsApp.', '#a3e635');
    }

    function startStatusPolling(phone) {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(async () => {
        try {
          const res = await fetch('/api/status/' + encodeURIComponent(phone));
          const data = await res.json();
          if (!data.ok) return;

          if (data.status === 'connected') {
            clearInterval(pollTimer);
            document.getElementById('codePopover').style.display = 'none';
            document.getElementById('disconnectBtn').style.display = 'inline-block';
            setBanner('Connected! Your number is now executing all Saziki Bot commands.', '#a3e635');
            fetchTelemetry();
          } else if (data.status === 'disconnected') {
            clearInterval(pollTimer);
            document.getElementById('codePopover').style.display = 'none';
            document.getElementById('disconnectBtn').style.display = 'none';
            setBanner('Session expired or disconnected.', '#fca5a5');
            fetchTelemetry();
          }
        } catch {}
      }, 3000);
    }

    async function disconnectNode() {
      if (!currentPhone) return;
      try {
        await fetch('/api/disconnect/' + encodeURIComponent(currentPhone), { method: 'POST' });
        if (pollTimer) clearInterval(pollTimer);
        document.getElementById('codePopover').style.display = 'none';
        document.getElementById('disconnectBtn').style.display = 'none';
        setBanner('Sub-bot session terminated and credentials wiped.', 'var(--muted)');
        fetchTelemetry();
      } catch {}
    }
  </script>
</body>
</html>`
}

const formatDuration = (ms) => {
  if (!ms || ms < 0) return '0s'
  const sec = Math.floor(ms / 1000)
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`, !d && !h && `${s}s`].filter(Boolean).join(' ')
}

const createExpressServer = async (port) => {
  if (stateStore.server && stateStore.port === port) {
    return { port: stateStore.port, alreadyRunning: true }
  }

  if (stateStore.server) {
    await new Promise((resolve) => stateStore.server.close(() => resolve()))
    stateStore.server = null
  }

  const app = express()
  app.use(express.json({ limit: '100kb' }))

  app.get('/', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.send(renderDashboardHtml())
  })

  app.get('/api/stats', (_req, res) => {
    let connected = 0
    const nodes = []
    for (const bot of stateStore.subBots.values()) {
      if (bot.status === 'connected') connected++
      nodes.push({
        name: bot.user?.name || `Node-${bot.phone.slice(-4)}`,
        maskedPhone: maskPhone(bot.phone),
        status: bot.status,
        uptime: bot.connectedAt ? formatDuration(Date.now() - bot.connectedAt) : 'Pending'
      })
    }

    const totalMem = os.totalmem()
    const usedMem = totalMem - os.freemem()
    const ramPercent = Math.min(99, Math.max(1, Math.round((usedMem / totalMem) * 100)))
    const rssMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1)
    
    // 🔴 Fixed: using mainHandler.getPlugins() instead of importing from lib/plugins.js
    const pluginsCount =
      typeof mainHandler.getPlugins === 'function' ? mainHandler.getPlugins()?.size || 0 : 0

    res.json({
      ok: true,
      connected,
      totalSessions: stateStore.subBots.size,
      plugins: pluginsCount,
      ramMb: rssMb,
      ramPercent,
      uptimeFormatted: formatDuration(process.uptime() * 1000),
      nodes: nodes.slice(0, 8)
    })
  })

  app.post('/api/pair', async (req, res) => {
    const ip =
      String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
        .split(',')[0]
        .trim()

    const rate = checkRateLimit(ip)
    if (!rate.allowed) {
      return res.status(429).json({
        ok: false,
        error: `Rate limit reached. Please wait ${rate.waitSec}s before requesting another code.`
      })
    }

    const phone = cleanPhone(req.body?.phone)
    if (!phone) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid phone number. Include country code (7-15 digits).'
      })
    }

    try {
      const result = await startSubBot(phone, { isRestore: false })
      return res.json({
        ok: true,
        phone: result.phone,
        status: result.status,
        code: result.code
      })
    } catch (err) {
      logger.warn(`[PairWeb] Pairing error for +${phone}: ${err.message}`)
      await stopSubBot(phone, true).catch(() => {})
      return res.status(500).json({
        ok: false,
        error: err.message || 'Failed to generate pairing code.'
      })
    }
  })

  app.get('/api/status/:phone', (req, res) => {
    const phone = cleanPhone(req.params.phone)
    if (!phone) return res.status(400).json({ ok: false, error: 'Invalid phone number' })

    const entry = stateStore.subBots.get(phone)
    if (!entry) {
      return res.json({ ok: true, phone, status: 'disconnected', user: null })
    }

    return res.json({
      ok: true,
      phone,
      status: entry.status,
      code: entry.code,
      user: entry.user,
      connectedAt: entry.connectedAt
    })
  })

  app.post('/api/disconnect/:phone', async (req, res) => {
    const phone = cleanPhone(req.params.phone)
    if (!phone) return res.status(400).json({ ok: false, error: 'Invalid phone number' })

    await stopSubBot(phone, true)
    return res.json({ ok: true, phone, status: 'disconnected' })
  })

  const server = http.createServer(app)

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`Port ${port} is already in use by another process.`))
      } else {
        reject(err)
      }
    })
    server.listen(port, '0.0.0.0', () => resolve())
  })

  stateStore.app = app
  stateStore.server = server
  stateStore.port = port

  await restoreExistingSessions()
  return { port, alreadyRunning: false }
}

export default async function handler(m, { conn, args = [], usedPrefix = '.', command = 'dashboard' }) {
  stateStore.mainConn = conn
  const sub = String(args[0] || '').toLowerCase()

  if (sub === 'stop' || sub === 'off') {
    if (!stateStore.server) {
      return m.reply('〘 ✕ 〙 *Server Offline*\n▷ The Dashboard portal is not currently running.')
    }
    await new Promise((resolve) => stateStore.server.close(() => resolve()))
    stateStore.server = null
    stateStore.port = null
    return m.reply('〘 ✓ 〙 *Portal Stopped*\n▷ Dashboard HTTP server has been shut down cleanly.')
  }

  if (sub === 'list' || sub === 'bots' || sub === 'status') {
    const entries = [...stateStore.subBots.values()]
    if (!entries.length) {
      return m.reply('〘 ◈ 〙 *No Active Sub-Bots*\n▷ There are currently no linked sub-bot sessions.')
    }

    const lines = [
      '⌘ *𝗔𝗖𝗧𝗜𝗩𝗘 𝗦𝗨𝗕-𝗕𝗢𝗧𝗦* ⌘',
      '',
      ...entries.map((b, i) => {
        const up = b.connectedAt ? formatDuration(Date.now() - b.connectedAt) : 'Pending'
        return `> ◈ *${i + 1}.* \`+${b.phone}\` • *${b.status.toUpperCase()}* (${up})`
      }),
      '',
      `▷ _Use *${usedPrefix}${command} kick <number>* to terminate a session._`
    ]
    return m.reply(lines.join('\n'))
  }

  if (sub === 'kick' || sub === 'remove' || sub === 'delete') {
    const phone = cleanPhone(args[1])
    if (!phone) {
      return m.reply(`〘 ✕ 〙 *Missing Number*\n▷ _Usage: ${usedPrefix}${command} kick <phone>_`)
    }
    await stopSubBot(phone, true)
    return m.reply(`〘 ✓ 〙 *Sub-Bot Removed*\n▷ Disconnected and deleted session for \`+${phone}\`.`)
  }

  const customPort = sub === 'start' ? args[1] : args[0]
  const targetPort = resolveDefaultPort(customPort)

  try {
    const { port, alreadyRunning } = await createExpressServer(targetPort)
    let connectedCount = 0
    for (const bot of stateStore.subBots.values()) {
      if (bot.status === 'connected') connectedCount++
    }

    return m.reply(
      [
        '⌘ *𝗦𝗔𝗭𝗜𝗞𝗜 𝗗𝗔𝗦𝗛𝗕𝗢𝗔𝗥𝗗 𝗣𝗢𝗥𝗧𝗔𝗟* ⌘',
        '',
        `> ✦ *Status:* ${alreadyRunning ? 'Online (Running)' : 'Launched ✓'}`,
        `> ✦ *Public URL:* ${PUBLIC_DOMAIN}`,
        `> ✦ *Direct Node:* http://${NODE_HOST}:${port}`,
        `> ✦ *Bind Address:* 0.0.0.0:${port}`,
        `> ✦ *Connected Bots:* ${connectedCount} Active`,
        '',
        '✦ *𝗠𝗔𝗡𝗔𝗚𝗘𝗠𝗘𝗡𝗧 𝗖𝗢𝗠𝗠𝗔𝗡𝗗𝗦*',
        `> ◈ *${usedPrefix}${command} list* • View connected sub-bots`,
        `> ◈ *${usedPrefix}${command} kick <num>* • Disconnect a sub-bot`,
        `> ◈ *${usedPrefix}${command} stop* • Shut down web portal`,
        '',
        '▷ _Share the Public URL with users so they can link their number._'
      ].join('\n')
    )
  } catch (err) {
    logger.error(`[Dashboard] Server start error: ${err.message}`)
    return m.reply(
      [
        '〘 ✕ 〙 *𝗣𝗢𝗥𝗧𝗔𝗟 𝗦𝗧𝗔𝗥𝗧 𝗙𝗔𝗜𝗟𝗘𝗗*',
        '',
        `> ◈ *Port:* ${targetPort}`,
        `> ◈ *Error:* ${err.message}`,
        '',
        `▷ _Try another port: *${usedPrefix}${command} start 25401*_`
      ].join('\n')
    )
  }
}

handler.help = ['dashboard [start|stop|list|kick] [port]']
handler.tags = ['owner', 'main']
handler.command = ['dashboard', 'subbotweb', 'linkbot']
handler.owner = true