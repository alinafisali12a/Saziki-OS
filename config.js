import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

let pkg = { version: '2.5.0', description: 'Saziki Bot' }
try {
  pkg = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf-8'))
} catch (err) {}

// ---------------------------------------------------------------- helpers

const bool = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback
  return ['1', 'true', 'yes', 'y', 'on', 'enabled'].includes(String(value).trim().toLowerCase())
}

const num = (value, fallback) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

const list = (value, fallback = []) => {
  if (!value) return fallback
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

const digits = (value) => String(value || '').replace(/\D/g, '')

// A custom pairing code must be exactly 8 letters or digits, anything else is ignored
const pairCode = (value) => {
  const clean = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return clean.length === 8 ? clean : ''
}

const defaultOwners = ['212715388743', '212719558797'].map(digits).filter(Boolean)

// ---------------------------------------------------------------- config

const config = {
  // [ Bot Identity & Branding ]
  botName: process.env.BOT_NAME || 'Saziki Bot',
  version: pkg.version || '2.5.0',
  description: pkg.description || 'Saziki Bot',
  author: 'alinafis',
  channelUrl: 'https://whatsapp.com/channel/0029VbB8fdr4inolWgXQ8l2a',
  websiteUrl: 'https://www.instagram.com/a_moment.0s?gwpx=dTNxN2V2am1wNzVh',

  // [ Command Prefixes & Owners ]
  prefix: process.env.PREFIX || '.',
  commandPrefixes: list(process.env.COMMAND_PREFIXES, ['.', '/', '!', '#']),
  ownerNumbers: list(process.env.OWNER_NUMBERS, defaultOwners).map(digits).filter(Boolean),

  // [ System Directories & Storage Paths ]
  authFolder: path.join(__dirname, 'session'),
  subSessionsFolder: path.join(__dirname, 'sub-sessions'),
  storeFile: path.join(__dirname, 'database', 'store.json'),
  limitStorePath: path.join(__dirname, 'database', 'limit-premium.json'),
  tempFolder: path.join(__dirname, 'temp'),
  pluginFolder: path.join(__dirname, 'plugins'),
  binFolder: path.join(__dirname, 'bin'),

  // [ Primary WhatsApp Pairing & Connection ]
  usePairingCode: bool(process.env.USE_PAIRING_CODE, true),
  phoneNumber: digits(process.env.PHONE_NUMBER || '212612647986'),
  // Fixed 8-character pairing code. Override with PAIRING_CODE, or set PAIRING_CODE=random for a random one.
  pairingCode: String(process.env.PAIRING_CODE || '').toLowerCase() === 'random'
    ? ''
    : pairCode(process.env.PAIRING_CODE || 'SAZIKI27'),
  pairingDelay: num(process.env.PAIRING_DELAY, 3000),

  autoReconnect: bool(process.env.AUTO_RECONNECT, true),
  maxReconnectAttempts: num(process.env.MAX_RECONNECT_ATTEMPTS, 20),
  reconnectBaseDelay: num(process.env.RECONNECT_BASE_DELAY, 3000),
  reconnectMaxDelay: num(process.env.RECONNECT_MAX_DELAY, 60000),

  // [ Presence & Behavior ]
  markOnlineOnConnect: bool(process.env.MARK_ONLINE, true),
  syncFullHistory: bool(process.env.SYNC_FULL_HISTORY, false),
  emitOwnEvents: bool(process.env.EMIT_OWN_EVENTS, false),
  readMessages: bool(process.env.READ_MESSAGES, false),
  autoTyping: bool(process.env.AUTO_TYPING, false),
  selfMode: bool(process.env.SELF_MODE, false),
  ignoreBroadcast: bool(process.env.IGNORE_BROADCAST, true),

  // [ Limit & Premium Access System ]
  defaultLimit: num(process.env.DEFAULT_LIMIT, 25),
  premiumDailyLimit: num(process.env.PREMIUM_DAILY_LIMIT, 250),
  premiumUnlimited: bool(process.env.PREMIUM_UNLIMITED, true),
  preserveBonusLimit: bool(process.env.PRESERVE_BONUS_LIMIT, true),
  limitResetTimezone: process.env.LIMIT_RESET_TZ || 'UTC',

  // [ Registration Gate ]
  registration: {
    enforce: bool(process.env.REGISTRATION_ENFORCE, false)
  },

  // [ PairWeb & Sub-Bot Cloud Portal ]
  dashboardPort: num(
    process.env.DASHBOARD_PORT || process.env.SERVER_PORT || process.env.PORT,
    25400
  ),
  publicDomain: process.env.PUBLIC_DOMAIN || 'http://sazikibot.spcfy.eu',
  nodeHost: process.env.NODE_HOST || 'de17.spaceify.eu',

  // [ Security & Automated Moderation ]
  antiSpam: {
    enabled: bool(process.env.ANTISPAM_ENABLED, true),
    message:
      '〘 ⚠ 〙 *Anti-Spam Protection*\n▷ _Repeated messages are not allowed. Please slow down._',
    windowMs: 5000,
    maxMessages: 8,
    warnLimit: 3,
    muteMs: 30000
  },
  antiCall: {
    enabled: bool(process.env.ANTICALL_ENABLED, true),
    message:
      '〘 ✕ 〙 *Incoming Calls Blocked*\n▷ _Direct calls are not accepted. Use *.menu* to view commands._',
    reject: true
  },
  antiLink: {
    enabled: bool(process.env.ANTILINK_ENABLED, true),
    message:
      '〘 ⚠ 〙 *External Link Detected*\n▷ _Sharing external links is not permitted in this group._',
    warnLimit: 2,
    action: 'delete',
    allowGroups: false
  },

  // [ Group Welcome & Goodbye Events ]
  welcome: {
    enabled: bool(process.env.WELCOME_ENABLED, true),
    image: 'media/welcome/welcome.jpg'
  },
  goodbye: {
    enabled: bool(process.env.GOODBYE_ENABLED, true),
    image: 'media/welcome/goodbye.jpg'
  },

  // [ Plugin Loader & Hot-Reload ]
  pluginReload: bool(process.env.PLUGIN_RELOAD, true),
  pluginWatchDebounce: num(process.env.PLUGIN_WATCH_DEBOUNCE, 300),

  // [ Temporary Storage & Disk Cleanup ]
  tempCleanup: bool(process.env.TEMP_CLEANUP, true),
  tempCleanupInterval: 15 * 60 * 1000,
  tempMaxAge: 30 * 60 * 1000,
  tempMinFreeBytes: 500 * 5120 * 5120,

  // [ Download & Media Size Limits ]
  maxDownloadSize: 6 * 1024 * 1024 * 1024,
  apkMaxSize: 3 * 1024 * 1024 * 1024,

  // [ External Binaries & Auto-Installer ]
  autoInstallTools: bool(process.env.AUTO_INSTALL_TOOLS, true),
  autoInstallFfmpeg: bool(process.env.AUTO_INSTALL_FFMPEG, false),
  toolDownloadTimeout: 1280000,

  // [ Error Reporting & Command Execution Limits ]
  ownerErrorNotify: bool(process.env.OWNER_ERROR_NOTIFY, true),
  ownerErrorCooldown: 60000,
  cooldownMs: num(process.env.COOLDOWN_MS, 3000),
  maxCommandLength: 4000,

  // [ F-Droid Repository Settings ]
  fdroid: {
    enabled: true,
    maxSizeMB: 250,
    searchLimit: 16,
    timeoutMs: 25000
  },

  // [ System Logger ]
  logger: {
    level: process.env.LOG_LEVEL || 'warn'
  }
}

export default config
export { bool, num, list, pairCode, __dirname as rootDir }
