import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'
import logger from './print.js'

const STORE_FILE = path.resolve(
  process.cwd(),
  config.limitStorePath || './database/limit-premium.json'
)
const STORE_DIR = path.dirname(STORE_FILE)

const DEFAULT_FREE_LIMIT = Number.isFinite(config.defaultLimit) ? config.defaultLimit : 25
const DEFAULT_PREM_LIMIT = Number.isFinite(config.premiumDailyLimit)
  ? config.premiumDailyLimit
  : 250
const PREMIUM_UNLIMITED =
  config.premiumUnlimited !== undefined ? Boolean(config.premiumUnlimited) : true
const PRESERVE_BONUS =
  config.preserveBonusLimit !== undefined ? Boolean(config.preserveBonusLimit) : true
const RESET_TZ = config.limitResetTimezone || 'UTC'

const deductedMessageIds = new Set()

const state = {
  loaded: false,
  dirty: false,
  saveTimer: null,
  data: {
    version: 1,
    lastGlobalReset: '',
    lidToPn: {},
    pnToLid: {},
    users: {}
  }
}

export const digitsOnly = (value) =>
  String(value || '')
    .split('@')[0]
    .split(':')[0]
    .replace(/\D/g, '')

export const currentPeriodKey = () => {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: RESET_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date())
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

export const msUntilNextReset = () => {
  const now = new Date()
  const tomorrow = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0)
  )
  return Math.max(1000, tomorrow.getTime() - now.getTime())
}

export const formatDuration = (ms) => {
  if (!Number.isFinite(ms) || ms <= 0) return 'Expired'
  const totalSec = Math.floor(ms / 1000)
  const d = Math.floor(totalSec / 86400)
  const h = Math.floor((totalSec % 86400) / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const parts = []
  if (d > 0) parts.push(`${d}d`)
  if (h > 0) parts.push(`${h}h`)
  if (m > 0) parts.push(`${m}m`)
  if (!d && !h && s > 0) parts.push(`${s}s`)
  return parts.join(' ') || '0s'
}

export const parseDuration = (input) => {
  const raw = String(input || '').trim().toLowerCase()
  if (!raw) return null
  if (['perm', 'permanent', 'lifetime', 'forever', 'inf', 'unlimited'].includes(raw)) {
    return { permanent: true, ms: null, label: 'Permanent' }
  }

  const regex = /(\d+)\s*(mo|month|months|y|yr|year|years|w|wk|week|weeks|d|day|days|h|hr|hour|hours|m|min|mins|minute|minutes)/g
  let totalMs = 0
  let matched = false
  let match

  while ((match = regex.exec(raw)) !== null) {
    matched = true
    const val = Number(match[1])
    const unit = match[2]
    if (unit.startsWith('mo')) totalMs += val * 30 * 86400 * 1000
    else if (unit.startsWith('y')) totalMs += val * 365 * 86400 * 1000
    else if (unit.startsWith('w')) totalMs += val * 7 * 86400 * 1000
    else if (unit.startsWith('d')) totalMs += val * 86400 * 1000
    else if (unit.startsWith('h')) totalMs += val * 3600 * 1000
    else if (unit.startsWith('m')) totalMs += val * 60 * 1000
  }

  if (!matched && /^\d+$/.test(raw)) {
    const days = Number(raw)
    if (days > 0) {
      totalMs = days * 86400 * 1000
      matched = true
    }
  }

  if (!matched || totalMs <= 0) return null
  return {
    permanent: false,
    ms: totalMs,
    label: formatDuration(totalMs)
  }
}

const ensureLoaded = () => {
  if (state.loaded) return
  state.loaded = true
  try {
    if (!fs.existsSync(STORE_DIR)) {
      fs.mkdirSync(STORE_DIR, { recursive: true })
    }
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        state.data = {
          version: 1,
          lastGlobalReset: parsed.lastGlobalReset || currentPeriodKey(),
          lidToPn: parsed.lidToPn || {},
          pnToLid: parsed.pnToLid || {},
          users: parsed.users || {}
        }
      }
    } else {
      state.data.lastGlobalReset = currentPeriodKey()
      flushStoreSync()
    }
  } catch (err) {
    logger.warn(`[LimitPremium] Failed to read store, initializing fresh: ${err.message}`)
  }
}

export const flushStoreSync = () => {
  if (!state.loaded) return
  if (state.saveTimer) {
    clearTimeout(state.saveTimer)
    state.saveTimer = null
  }
  try {
    if (!fs.existsSync(STORE_DIR)) {
      fs.mkdirSync(STORE_DIR, { recursive: true })
    }
    const tmpFile = `${STORE_FILE}.tmp`
    fs.writeFileSync(tmpFile, JSON.stringify(state.data, null, 2), 'utf8')
    fs.renameSync(tmpFile, STORE_FILE)
    state.dirty = false
  } catch (err) {
    logger.error(`[LimitPremium] Failed to write store: ${err.message}`)
  }
}

export const scheduleSave = () => {
  ensureLoaded()
  state.dirty = true
  if (state.saveTimer) return
  state.saveTimer = setTimeout(() => {
    state.saveTimer = null
    if (state.dirty) flushStoreSync()
  }, 800)
  if (typeof state.saveTimer.unref === 'function') {
    state.saveTimer.unref()
  }
}

const setupExitHooks = () => {
  if (global.__sazikiLimitHooksRegistered) return
  global.__sazikiLimitHooksRegistered = true
  const onExit = () => {
    if (state.dirty) flushStoreSync()
  }
  process.once('exit', onExit)
  process.once('SIGINT', () => {
    onExit()
    process.exit(0)
  })
  process.once('SIGTERM', () => {
    onExit()
    process.exit(0)
  })
}
setupExitHooks()

const createDefaultUserRecord = (id, name = 'User') => ({
  id,
  name: name || 'User',
  limit: DEFAULT_FREE_LIMIT,
  totalUsed: 0,
  lastResetPeriod: currentPeriodKey(),
  createdAt: Date.now(),
  updatedAt: Date.now(),
  premium: {
    active: false,
    permanent: false,
    expiresAt: null,
    grantedAt: null,
    grantedBy: null
  }
})

export const linkIdentity = (pnInput, lidInput) => {
  ensureLoaded()
  const pn = digitsOnly(pnInput)
  const lid = digitsOnly(lidInput)
  if (!pn || !lid || pn === lid) return pn || lid

  let changed = false
  if (state.data.lidToPn[lid] !== pn) {
    state.data.lidToPn[lid] = pn
    changed = true
  }
  if (state.data.pnToLid[pn] !== lid) {
    state.data.pnToLid[pn] = lid
    changed = true
  }

  const lidKey = `lid:${lid}`
  const lidRecord = state.data.users[lidKey]
  if (lidRecord) {
    const pnRecord =
      state.data.users[pn] || (state.data.users[pn] = createDefaultUserRecord(pn, lidRecord.name))

    const usedFromLid = Math.max(0, DEFAULT_FREE_LIMIT - (lidRecord.limit ?? DEFAULT_FREE_LIMIT))
    pnRecord.limit = Math.max(0, pnRecord.limit - usedFromLid)
    pnRecord.totalUsed = (pnRecord.totalUsed || 0) + (lidRecord.totalUsed || 0)

    if (lidRecord.premium?.active && !pnRecord.premium?.active) {
      pnRecord.premium = { ...lidRecord.premium }
    } else if (lidRecord.premium?.permanent) {
      pnRecord.premium.permanent = true
      pnRecord.premium.active = true
    } else if (
      lidRecord.premium?.expiresAt &&
      (!pnRecord.premium?.expiresAt || lidRecord.premium.expiresAt > pnRecord.premium.expiresAt)
    ) {
      pnRecord.premium = { ...lidRecord.premium }
    }

    delete state.data.users[lidKey]
    changed = true
  }

  if (changed) scheduleSave()
  return pn
}

export const resolveCanonicalKey = ({ pn, lid, sender } = {}) => {
  ensureLoaded()
  const cleanPn = digitsOnly(pn)
  const cleanLid = digitsOnly(lid)

  if (cleanPn && cleanLid) {
    return linkIdentity(cleanPn, cleanLid)
  }
  if (cleanPn) return cleanPn

  if (cleanLid) {
    const mappedPn = state.data.lidToPn[cleanLid]
    if (mappedPn) return mappedPn
    return `lid:${cleanLid}`
  }

  const raw = String(sender || '')

  // Canonical keys of unmapped LID users look like "lid:123"; keep them as they are.
  if (raw.startsWith('lid:')) {
    const lidDigits = raw.slice(4).replace(/\D/g, '')
    return lidDigits ? state.data.lidToPn[lidDigits] || `lid:${lidDigits}` : null
  }

  const rawDigits = digitsOnly(raw)
  if (!rawDigits) return null

  if (raw.endsWith('@lid')) {
    return state.data.lidToPn[rawDigits] || `lid:${rawDigits}`
  }
  if (state.data.lidToPn[rawDigits]) {
    return state.data.lidToPn[rawDigits]
  }
  return rawDigits
}

const syncUserMaintenance = (user) => {
  if (!user) return null
  let modified = false
  const now = Date.now()
  const today = currentPeriodKey()

  if (user.premium?.active && !user.premium.permanent) {
    if (!user.premium.expiresAt || now >= user.premium.expiresAt) {
      user.premium.active = false
      user.premium.permanent = false
      user.premium.expiresAt = null
      modified = true
    }
  }

  if (user.lastResetPeriod !== today) {
    const targetAllowance = user.premium?.active ? DEFAULT_PREM_LIMIT : DEFAULT_FREE_LIMIT
    user.limit = PRESERVE_BONUS
      ? Math.max(user.limit ?? 0, targetAllowance)
      : targetAllowance
    user.lastResetPeriod = today
    modified = true
  }

  if (modified) {
    user.updatedAt = now
    scheduleSave()
  }
  return user
}

export const getUserProfile = (identityInput, pushName = 'User') => {
  ensureLoaded()
  const key =
    typeof identityInput === 'string'
      ? resolveCanonicalKey({ sender: identityInput })
      : resolveCanonicalKey({
          pn: identityInput?.senderPn || identityInput?.pn,
          lid: identityInput?.senderLid || identityInput?.lid,
          sender: identityInput?.sender
        })

  if (!key) return null

  let user = state.data.users[key]
  if (!user) {
    user = createDefaultUserRecord(key, pushName || identityInput?.pushName)
    state.data.users[key] = user
    scheduleSave()
  } else if (pushName && pushName !== 'User' && user.name !== pushName) {
    user.name = pushName
    scheduleSave()
  }

  return syncUserMaintenance(user)
}

export const isPremiumUser = (mOrIdentity, ownerFlag = false) => {
  if (ownerFlag) return true
  const user = getUserProfile(mOrIdentity, mOrIdentity?.pushName)
  if (!user) return false
  return Boolean(user.premium?.active)
}

export const getStatusSummary = (mOrIdentity, ownerFlag = false) => {
  const user = getUserProfile(mOrIdentity, mOrIdentity?.pushName)
  const isPrem = Boolean(ownerFlag || user?.premium?.active)
  const isUnlimited = Boolean(ownerFlag || (isPrem && PREMIUM_UNLIMITED))
  const maxDaily = isPrem ? DEFAULT_PREM_LIMIT : DEFAULT_FREE_LIMIT
  const remaining = isUnlimited ? Infinity : Math.max(0, user?.limit ?? DEFAULT_FREE_LIMIT)

  let tier = 'Standard'
  if (ownerFlag) tier = 'Owner'
  else if (user?.premium?.permanent) tier = 'Premium (Lifetime)'
  else if (user?.premium?.active) tier = 'Premium'

  const expiresRemainingMs =
    user?.premium?.active && !user?.premium?.permanent && user?.premium?.expiresAt
      ? Math.max(0, user.premium.expiresAt - Date.now())
      : null

  return {
    id: user?.id || 'unknown',
    name: user?.name || 'User',
    tier,
    isOwner: Boolean(ownerFlag),
    isPremium: isPrem,
    isPermanent: Boolean(ownerFlag || user?.premium?.permanent),
    isUnlimited,
    limit: remaining,
    maxDaily,
    totalUsed: user?.totalUsed || 0,
    expiresAt: user?.premium?.expiresAt || null,
    expiresIn: user?.premium?.permanent
      ? 'Lifetime'
      : expiresRemainingMs !== null
        ? formatDuration(expiresRemainingMs)
        : 'None',
    resetIn: formatDuration(msUntilNextReset())
  }
}

export const checkAccessBeforeExecute = (m, plugin, ownerFlag = false) => {
  const summary = getStatusSummary(m, ownerFlag)
  const requiredCost =
    plugin.limit === true
      ? 1
      : Number.isFinite(Number(plugin.limit)) && Number(plugin.limit) > 0
        ? Math.floor(Number(plugin.limit))
        : 0

  if (plugin.premium && !summary.isPremium) {
    return {
      allowed: false,
      reason: 'premium_only',
      cost: requiredCost,
      summary,
      message: [
        '〘 ✕ 〙 *𝗣𝗥𝗘𝗠𝗜𝗨𝗠 𝗔𝗖𝗖𝗘𝗦𝗦 𝗥𝗘𝗤𝗨𝗜𝗥𝗘𝗗*',
        '',
        `> ✦ *Command:* ${m.prefix || '.'}${m.command}`,
        `> ✦ *Your Tier:* ${summary.tier}`,
        '> ✦ *Requirement:* Active Premium Membership',
        '',
        '▷ _Contact the bot owner to upgrade your account to Premium._'
      ].join('\n')
    }
  }

  if (requiredCost > 0 && !summary.isUnlimited && summary.limit < requiredCost) {
    return {
      allowed: false,
      reason: 'limit_exhausted',
      cost: requiredCost,
      summary,
      message: [
        '〘 ✕ 〙 *𝗗𝗔𝗜𝗟𝗬 𝗟𝗜𝗠𝗜𝗧 𝗘𝗫𝗛𝗔𝗨𝗦𝗧𝗘𝗗*',
        '',
        `> ✦ *Command Cost:* ${requiredCost} Limit`,
        `> ✦ *Remaining:* ${summary.limit} / ${summary.maxDaily}`,
        `> ✦ *Auto Reset In:* ${summary.resetIn}`,
        '',
        '▷ _Upgrade to Premium for unlimited access or wait for the daily reset._'
      ].join('\n')
    }
  }

  return {
    allowed: true,
    cost: requiredCost,
    summary
  }
}

export const commitLimitDeduction = (m, cost = 1, ownerFlag = false) => {
  const amount = Number(cost)
  if (!Number.isFinite(amount) || amount <= 0) return { deducted: false, remaining: null }
  if (m?.skipLimit) return { deducted: false, remaining: null }

  const msgId = m?.id || m?.key?.id
  if (msgId) {
    if (deductedMessageIds.has(msgId)) {
      return { deducted: false, remaining: null }
    }
    deductedMessageIds.add(msgId)
    if (deductedMessageIds.size > 5000) {
      const oldest = deductedMessageIds.values().next().value
      deductedMessageIds.delete(oldest)
    }
  }

  const user = getUserProfile(m, m?.pushName)
  if (!user) return { deducted: false, remaining: null }

  const isPrem = Boolean(ownerFlag || user.premium?.active)
  if (ownerFlag || (isPrem && PREMIUM_UNLIMITED)) {
    user.totalUsed = (user.totalUsed || 0) + amount
    user.updatedAt = Date.now()
    scheduleSave()
    return { deducted: false, remaining: Infinity }
  }

  user.limit = Math.max(0, (user.limit ?? DEFAULT_FREE_LIMIT) - amount)
  user.totalUsed = (user.totalUsed || 0) + amount
  user.updatedAt = Date.now()
  scheduleSave()

  return {
    deducted: true,
    cost: amount,
    remaining: user.limit
  }
}

export const addLimit = (targetIdentity, amount) => {
  const user = getUserProfile(targetIdentity)
  const delta = Math.floor(Number(amount) || 0)
  if (!user || !delta) return null
  user.limit = Math.max(0, (user.limit || 0) + delta)
  user.updatedAt = Date.now()
  scheduleSave()
  return user
}

export const setLimit = (targetIdentity, exactAmount) => {
  const user = getUserProfile(targetIdentity)
  const val = Math.max(0, Math.floor(Number(exactAmount) || 0))
  if (!user) return null
  user.limit = val
  user.updatedAt = Date.now()
  scheduleSave()
  return user
}

export const resetLimits = (targetIdentity = null) => {
  ensureLoaded()
  const today = currentPeriodKey()
  if (targetIdentity) {
    const user = getUserProfile(targetIdentity)
    if (!user) return 0
    user.limit = user.premium?.active ? DEFAULT_PREM_LIMIT : DEFAULT_FREE_LIMIT
    user.lastResetPeriod = today
    user.updatedAt = Date.now()
    scheduleSave()
    return 1
  }

  let count = 0
  for (const user of Object.values(state.data.users)) {
    syncUserMaintenance(user)
    user.limit = user.premium?.active ? DEFAULT_PREM_LIMIT : DEFAULT_FREE_LIMIT
    user.lastResetPeriod = today
    user.updatedAt = Date.now()
    count++
  }
  state.data.lastGlobalReset = today
  scheduleSave()
  return count
}

export const grantPremium = (targetIdentity, durationInput, grantedBy = 'Owner') => {
  const parsed = parseDuration(durationInput)
  if (!parsed) return null
  const user = getUserProfile(targetIdentity)
  if (!user) return null

  const now = Date.now()
  if (parsed.permanent) {
    user.premium = {
      active: true,
      permanent: true,
      expiresAt: null,
      grantedAt: now,
      grantedBy
    }
  } else {
    const baseTime =
      user.premium?.active && !user.premium?.permanent && user.premium?.expiresAt > now
        ? user.premium.expiresAt
        : now
    user.premium = {
      active: true,
      permanent: false,
      expiresAt: baseTime + parsed.ms,
      grantedAt: now,
      grantedBy
    }
  }

  if (user.limit < DEFAULT_PREM_LIMIT) {
    user.limit = DEFAULT_PREM_LIMIT
  }
  user.updatedAt = now
  scheduleSave()
  return { user, duration: parsed }
}

export const revokePremium = (targetIdentity) => {
  const user = getUserProfile(targetIdentity)
  if (!user) return null
  user.premium = {
    active: false,
    permanent: false,
    expiresAt: null,
    grantedAt: null,
    grantedBy: null
  }
  if (user.limit > DEFAULT_FREE_LIMIT) {
    user.limit = DEFAULT_FREE_LIMIT
  }
  user.updatedAt = Date.now()
  scheduleSave()
  return user
}

export const listPremiumUsers = () => {
  ensureLoaded()
  const active = []
  for (const user of Object.values(state.data.users)) {
    syncUserMaintenance(user)
    if (user.premium?.active) {
      const remainingMs =
        !user.premium.permanent && user.premium.expiresAt
          ? Math.max(0, user.premium.expiresAt - Date.now())
          : null
      active.push({
        id: user.id,
        name: user.name || 'User',
        permanent: Boolean(user.premium.permanent),
        expiresAt: user.premium.expiresAt,
        expiresIn: user.premium.permanent ? 'Lifetime' : formatDuration(remainingMs)
      })
    }
  }
  return active
}

export const resolveTargetIdentity = async (conn, m, rawArg) => {
  ensureLoaded()
  const mentioned = m?.mentionedJid?.[0]
  const quotedSender = m?.quoted?.sender
  const candidate = rawArg || mentioned || quotedSender
  if (!candidate) return null

  const str = String(candidate).trim()
  if (str.startsWith('lid:')) {
    const lidDigits = str.slice(4).replace(/\D/g, '')
    return lidDigits ? state.data.lidToPn[lidDigits] || `lid:${lidDigits}` : null
  }
  const rawDigits = digitsOnly(str)
  if (!rawDigits) return null

  // Only accept something that really looks like one user: a phone number (7-15 digits),
  // a WhatsApp jid or a "lid:" key. Words like "30d" or "all" must never become a target.
  if (!str.includes('@') && (!/^\+?[\d\s-]+$/.test(str) || rawDigits.length < 7 || rawDigits.length > 15)) return null

  if (str.endsWith('@lid')) {
    if (state.data.lidToPn[rawDigits]) {
      return state.data.lidToPn[rawDigits]
    }
    if (conn?.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pnJid = await conn.signalRepository.lidMapping.getPNForLID(str)
        const pnDigits = digitsOnly(pnJid)
        if (pnDigits) return linkIdentity(pnDigits, rawDigits)
      } catch {}
    }
    const meta = m?.groupMetadata
    if (meta?.participants) {
      const found = meta.participants.find((p) =>
        [p?.id, p?.lid, p?.jid, p?.pn].some((id) => digitsOnly(id) === rawDigits)
      )
      if (found) {
        const pnSrc = found.pn || found.jid || found.phoneNumber
        const pnDigits = digitsOnly(pnSrc)
        if (pnDigits && !String(pnSrc).endsWith('@lid')) {
          return linkIdentity(pnDigits, rawDigits)
        }
      }
    }
    return `lid:${rawDigits}`
  }

  return state.data.lidToPn[rawDigits] || rawDigits
}

export default {
  digitsOnly,
  currentPeriodKey,
  msUntilNextReset,
  formatDuration,
  parseDuration,
  linkIdentity,
  resolveCanonicalKey,
  getUserProfile,
  isPremiumUser,
  getStatusSummary,
  checkAccessBeforeExecute,
  commitLimitDeduction,
  addLimit,
  setLimit,
  resetLimits,
  grantPremium,
  revokePremium,
  listPremiumUsers,
  resolveTargetIdentity,
  flushStoreSync
}