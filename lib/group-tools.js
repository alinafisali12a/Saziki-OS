import config from '../config.js'

export const digitsOf = (value) => String(value || '').replace(/\D/g, '')

export const toUserJid = (input) => {
  if (!input) return null
  const raw = String(input).trim()
  if (raw.endsWith('@g.us')) return raw
  if (raw.includes('@')) return raw
  const digits = digitsOf(raw)
  if (!digits) return null
  return `${digits}@s.whatsapp.net`
}

export const displayNum = (jid) => digitsOf(jid) || String(jid || '').split('@')[0] || '-'

export const extractTargets = (m, args) => {
  const mentioned = m.mentionedJid?.filter(Boolean) || []
  if (mentioned.length) return mentioned
  if (m.quoted?.sender) return [m.quoted.sender]
  const fromArgs = args
    .map((item) => toUserJid(item))
    .filter(Boolean)
  return fromArgs
}

export const parseBool = (value) => {
  const raw = String(value || '').trim().toLowerCase()
  if (['on', '1', 'true', 'yes', 'enable', 'aktif'].includes(raw)) return true
  if (['off', '0', 'false', 'no', 'disable', 'nonaktif'].includes(raw)) return false
  return null
}

export const parseDuration = (input) => {
  const raw = String(input || '').trim().toLowerCase()
  if (!raw) return null
  const match = raw.match(/^(\d+)\s*(s|sec|m|min|h|hr|d|jam|menit|detik)?$/)
  if (!match) return null
  const n = Number(match[1])
  const unit = match[2] || 'm'
  const ms =
    unit.startsWith('s') || unit === 'detik' ? n * 1000
      : unit.startsWith('h') || unit === 'jam' ? n * 3600000
        : unit.startsWith('d') ? n * 86400000
          : n * 60000
  return ms > 0 ? ms : null
}

export const parseClock = (input) => {
  const match = String(input || '').trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/)
  if (!match) return null
  return `${match[1].padStart(2, '0')}:${match[2]}`
}

export const formatTime = (date = new Date()) => {
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const formatWhen = (ts) => {
  if (!ts) return '-'
  const date = new Date(ts)
  return `${date.toLocaleDateString('id-ID')} ${formatTime(date)}`
}

export const inviteCode = (input) => {
  const raw = String(input || '').trim()
  const match = raw.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/i)
  if (match) return match[1]
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw
  return null
}

export const isAdminParticipant = (p) => p?.admin === 'admin' || p?.admin === 'superadmin'

export const participantJids = (metadata) =>
  (metadata?.participants || []).map((p) => p.id).filter(Boolean)

export const adminJids = (metadata) =>
  (metadata?.participants || []).filter(isAdminParticipant).map((p) => p.id)

export const botJids = (conn) => {
  const ids = [conn?.user?.id, conn?.user?.lid]
    .filter(Boolean)
    .map((jid) => String(jid).split(':')[0])
  return new Set(ids)
}

export const isBotJid = (conn, jid) => {
  const digits = digitsOf(jid)
  const self = botJids(conn)
  for (const id of self) {
    if (digits && digitsOf(id) === digits) return true
    if (String(id) === String(jid)) return true
  }
  return false
}

export const requireGroup = async (m) => {
  if (!m.isGroup) {
    await m.reply('Perintah ini hanya bisa digunakan di dalam grup.')
    return false
  }
  return true
}

export const requireAdmin = async (m, owner) => {
  if (owner || m.senderIsAdmin) return true
  await m.reply('Perintah ini hanya untuk admin grup atau owner bot.')
  return false
}

export const requireBotAdmin = async (m) => {
  if (m.botIsAdmin) return true
  await m.reply('Jadikan bot sebagai admin grup terlebih dahulu.')
  return false
}

export const monitorCard = ({ action, user, group, by, extra } = {}) => {
  const lines = [
    '╭─「 GROUP MONITOR 」',
    '│',
    `│ Action: ${action || '-'}`,
    user ? `│ User: ${user}` : null,
    group ? `│ Group: ${group}` : null,
    by ? `│ By: ${by}` : null,
    extra ? `│ ${extra}` : null,
    `│ Time: ${formatTime()}`,
    '│',
    `╰─ ${config.botName} Security`
  ]
  return lines.filter((item) => item !== null).join('\n')
}

export const safeGroupAction = async (fn, fallback = 'Aksi grup gagal.') => {
  try {
    return await fn()
  } catch (err) {
    const message = err?.message || fallback
    const error = new Error(message)
    error.cause = err
    throw error
  }
}

export default {
  digitsOf,
  toUserJid,
  displayNum,
  extractTargets,
  parseBool,
  parseDuration,
  parseClock,
  formatTime,
  formatWhen,
  inviteCode,
  participantJids,
  adminJids,
  requireGroup,
  requireAdmin,
  requireBotAdmin,
  monitorCard,
  isBotJid
}
