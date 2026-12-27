import './lib/ffbin.js'
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  delay
} from '@hiroosy/baileys-lite'
import { Boom } from '@hapi/boom'
import pino from 'pino'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'
import qrcode from 'qrcode-terminal'
import config from './config.js'
import logger from './lib/print.js'
import { bindStore, getMessage as storeGetMessage, cachedGroupMetadata, persistStore, stopPersistence } from './lib/store.js'
import { decorateConn } from './lib/simple.js'
import { startMessageHandler } from './main.js'
import { loadPlugins, watchPlugins, notifyOwner } from './handler.js'
import { ensureTools } from './lib/installer.js'
import { setRestartHandler } from './lib/runtime.js'
import { bindVoip, unbindVoip, startVoipListen } from './lib/voip.js'
import { bindModeration } from './lib/moderation.js'

let sock = null
let generation = 0
let connecting = false
let startPromise = null
let reconnectAttempts = 0
let stopped = false
let pairingRequested = false
let lastPairAt = 0
let cleanupTimer = null
let reconnectTimer = null
let shuttingDown = false

// A pairing code stays valid for about 2 minutes
const PAIR_CODE_TTL = 110000

// Digits only, no "+", spaces or dashes
const cleanPhone = () => String(config.phoneNumber || '').replace(/\D/g, '')

// WA_SIMPLE_SOCKET=1 skips the version lookup and the custom browser (same as the library example)
const simpleSocket = process.env.WA_SIMPLE_SOCKET === '1'

const ensureFolders = () => {
  for (const folder of [config.authFolder, config.tempFolder, path.dirname(config.storeFile)]) {
    if (!existsSync(folder)) mkdirSync(folder, { recursive: true })
  }
}

const cleanupTemp = () => {
  if (!config.tempCleanup) return
  try {
    if (!existsSync(config.tempFolder)) return
    const now = Date.now()
    for (const entry of readdirSync(config.tempFolder)) {
      const full = path.join(config.tempFolder, entry)
      try {
        const stats = statSync(full)
        if (!stats.isFile()) continue
        if (now - stats.mtimeMs > config.tempMaxAge) unlinkSync(full)
      } catch {
        // skip unreadable entries
      }
    }
  } catch (err) {
    logger.warn(`Temp cleanup failed: ${err.message}`)
  }
}

const startTempCleanup = () => {
  cleanupTemp()
  if (cleanupTimer) return
  cleanupTimer = setInterval(cleanupTemp, config.tempCleanupInterval)
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref()
}

const teardownSocket = async (current) => {
  if (!current) return
  generation += 1
  try {
    await unbindVoip()
  } catch {
    // ignore
  }
  try {
    current.ev?.removeAllListeners?.()
  } catch {
    // ignore
  }
  try {
    await current.end(undefined)
  } catch {
    // ignore
  }
}

const scheduleReconnect = () => {
  if (!config.autoReconnect || stopped) return
  if (reconnectAttempts >= config.maxReconnectAttempts) {
    logger.error(`Reconnect limit reached (${config.maxReconnectAttempts}). Bot stopped.`)
    stopped = true
    return
  }
  reconnectAttempts += 1
  if (reconnectTimer) return
  const backoff = Math.min(
    config.reconnectBaseDelay * 2 ** (reconnectAttempts - 1),
    config.reconnectMaxDelay
  )
  logger.warn(`Reconnecting in ${Math.round(backoff / 1000)}s (attempt ${reconnectAttempts}/${config.maxReconnectAttempts})`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    start(true).catch((err) => logger.error(`Reconnect failed: ${err.message}`))
  }, backoff)
  if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref()
}

const requestPairing = async (current) => {
  if (!config.usePairingCode) return
  if (current.authState?.creds?.registered) return
  const phone = cleanPhone()
  if (!phone) {
    logger.warn('Pairing code requested but PHONE_NUMBER is empty')
    return
  }
  // qr events repeat, so only ask for a fresh code after the previous one has expired
  if (pairingRequested && Date.now() - lastPairAt < PAIR_CODE_TTL) return
  pairingRequested = true
  lastPairAt = Date.now()
  try {
    const custom = config.pairingCode ? String(config.pairingCode).trim().toUpperCase() : ''
    const code = await current.requestPairingCode(phone, custom.length === 8 ? custom : undefined)
    const shown = String(code).length === 8 ? String(code).replace(/(.{4})(.{4})/, '$1-$2') : String(code)
    console.log('')
    console.log(logger.color('======================================================', 'green'))
    console.log(logger.color(' PAIRING CODE', 'bright'))
    console.log(` ${shown}`)
    console.log(logger.color(' WhatsApp > Linked devices > Link with phone number', 'gray'))
    console.log(logger.color(' then enter the code above. It is not saved to a file.', 'gray'))
    console.log(logger.color('======================================================', 'green'))
    console.log('')
  } catch (err) {
    pairingRequested = false
    lastPairAt = 0
    logger.error(`Pairing code request failed: ${err.message}`)
  }
}

const handleConnectionUpdate = async (current, update, gen) => {
  if (gen !== generation) return
  const { connection, lastDisconnect, qr } = update

  if (qr) {
    if (config.usePairingCode) {
      // the socket is ready for the handshake once the first qr event arrives
      await requestPairing(current)
    } else {
      qrcode.generate(qr, { small: true })
      logger.info('Scan the QR code above with WhatsApp > Linked devices.')
    }
  }

  if (connection === 'connecting') {
    logger.connection('Connecting to WhatsApp...')
  }

  if (connection === 'open') {
    reconnectAttempts = 0
    pairingRequested = false
    lastPairAt = 0
    connecting = false
    const user = current.user
    logger.success(`Connected as ${user?.name || user?.id || 'unknown'}`)
    if (config.markOnlineOnConnect) {
      current.sendPresenceUpdate('available').catch(() => {})
    }
    startVoipListen().catch((err) => logger.warn(`VoIP listen failed: ${err.message}`))
    bindModeration(current)
  }

  if (connection === 'close') {
    connecting = false
    const statusCode = lastDisconnect?.error instanceof Boom
      ? lastDisconnect.error.output?.statusCode
      : lastDisconnect?.error?.output?.statusCode
    const reason = lastDisconnect?.error?.message || 'unknown'
    logger.warn(`Connection closed (${statusCode || 'no-code'}): ${reason}`)

    if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.forbidden) {
      logger.error('Session logged out. Delete the session folder and pair again.')
      stopped = true
      return
    }
    if (statusCode === DisconnectReason.connectionReplaced) {
      logger.error('Connection replaced by another session. Stopping this instance.')
      stopped = true
      return
    }
    if (statusCode === DisconnectReason.restartRequired) {
      logger.info('Restart required by server, reconnecting immediately.')
      await start(true)
      return
    }
    pairingRequested = false
    lastPairAt = 0
    if (!stopped) scheduleReconnect()
  }
}

const createSocket = async () => {
  ensureFolders()
  const { state, saveCreds } = await useMultiFileAuthState(config.authFolder)

  let version
  if (!simpleSocket) {
    const latest = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }))
    version = latest.version
  }

  const loggerPino = pino({ level: config.logger.level })
  const options = {
    auth: state,
    logger: loggerPino,
    // the QR is rendered by handleConnectionUpdate, so the library must not print it a second time
    printQRInTerminal: false,
    markOnlineOnConnect: config.markOnlineOnConnect,
    syncFullHistory: config.syncFullHistory,
    getMessage: storeGetMessage,
    cachedGroupMetadata,
    shouldIgnoreJid: (jid) => {
      if (config.ignoreBroadcast && jid === 'status@broadcast') return false
      return false
    }
  }
  if (!simpleSocket) {
    if (version) options.version = version
    options.browser = Browsers.ubuntu('Chrome')
  }
  const socket = makeWASocket(options)

  const gen = ++generation
  sock = socket
  bindStore(socket.ev)
  decorateConn(socket)
  bindVoip(socket)
  bindModeration(socket)
  socket.ev.on('creds.update', saveCreds)
  socket.ev.on('connection.update', (update) => {
    handleConnectionUpdate(socket, update, gen).catch((err) =>
      logger.error(`connection.update handler failed: ${err.message}`)
    )
  })
  startMessageHandler(socket)

  return socket
}

export const start = async (isReconnect = false) => {
  if (startPromise && !isReconnect) return startPromise
  if (stopped && !isReconnect) {
    stopped = false
    reconnectAttempts = 0
  }
  if (connecting) return sock
  connecting = true
  startPromise = (async () => {
    try {
      if (sock) await teardownSocket(sock)
      const socket = await createSocket()
      logger.connection(isReconnect ? 'Socket recreated' : 'Socket created')
      return socket
    } catch (err) {
      connecting = false
      logger.error(`Startup failed: ${err.message}`)
      if (config.ownerErrorNotify && sock) {
        await notifyOwner(sock, `*Startup Error*\n\n${err.message}`).catch(() => {})
      }
      scheduleReconnect()
      return null
    } finally {
      startPromise = null
    }
  })()
  return startPromise
}

export const stop = async (options = {}) => {
  stopped = true
  connecting = false
  if (sock) {
    if (options.persist !== false) persistStore()
    await teardownSocket(sock)
    sock = null
  }
  stopPersistence()
  if (cleanupTimer) {
    clearInterval(cleanupTimer)
    cleanupTimer = null
  }
}

const softRestart = async (reason) => {
  logger.warn(`Restart requested (${reason})`)
  if (sock) {
    await notifyOwner(sock, `Bot restarting (${reason}).`).catch(() => {})
    persistStore()
    await teardownSocket(sock)
    sock = null
  }
  stopped = false
  reconnectAttempts = 0
  pairingRequested = false
  lastPairAt = 0
  connecting = false
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  await delay(1000)
  await start(true)
  if (sock) await notifyOwner(sock, 'Bot restarted successfully.').catch(() => {})
}

const registerShutdown = () => {
  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    if (reconnectTimer) clearTimeout(reconnectTimer)
    logger.warn(`Received ${signal}, shutting down...`)
    await stop()
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`)
  })
  process.on('uncaughtException', (err) => {
    logger.error(`Uncaught exception: ${err.message}`)
  })
}

const boot = async () => {
  logger.banner()
  ensureFolders()
  setRestartHandler(softRestart)
  registerShutdown()
  startTempCleanup()
  await loadPlugins()
  watchPlugins()
  logger.info(`Auth folder: ${config.authFolder}`)
  logger.info(`Pairing mode: ${config.usePairingCode ? 'code' : 'qr'} | Number: ${cleanPhone() || 'not set'}`)
  if (simpleSocket) logger.info('Simple socket mode is on (no version lookup, default browser)')
  ensureTools()
    .then((tools) => {
      if (tools?.ytdlp) logger.info(`Download engine ready: ${tools.ytdlp}`)
    })
    .catch((err) => logger.warn(`Tool setup failed: ${err.message}`))
  await start()
}

export { sock }
export default boot

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  boot().catch((err) => {
    logger.error(`Fatal boot error: ${err.message}`)
    process.exit(1)
  })
}