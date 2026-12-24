import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import path from 'path'
import config from '../config.js'
import logger from './print.js'
import { digitsOf, formatWhen } from './group-tools.js'

const file = path.join(path.dirname(config.storeFile), 'moderation.json')

const empty = () => ({
  warnings: {},
  mutes: {},
  locks: {},
  schedules: {},
  monitors: {},
  logs: {},
  flood: {},
  callHits: {}
})

let cache = null
let saveTimer = null
let lockTimers = new Map()
let scheduleTimers = new Map()
let schedulerStarted = false
let sockRef = null

const ensureDir = () => {
  const dir = path.dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

const load = () => {
  if (cache) return cache
  cache = empty()
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8'))
      cache = { ...empty(), ...parsed }
      cache.warnings = parsed.warnings || {}
      cache.mutes = parsed.mutes || {}
      cache.locks = parsed.locks || {}
      cache.schedules = parsed.schedules || {}
      cache.monitors = parsed.monitors || {}
      cache.logs = parsed.logs || {}
      cache.flood = parsed.flood || {}
      cache.callHits = parsed.callHits || {}
    }
  } catch (err) {
    logger.warn(`Moderation store load failed: ${err.message}`)
  }
  return cache
}

const persist = () => {
  try {
    ensureDir()
    const data = load()
    writeFileSync(file, JSON.stringify({
      warnings: data.warnings,
      mutes: data.mutes,
      locks: data.locks,
      schedules: data.schedules,
      monitors: data.monitors,
      logs: data.logs,
      callHits: data.callHits
    }, null, 2))
  } catch (err) {
    logger.warn(`Moderation store save failed: ${err.message}`)
  }
}

const save = () => {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    persist()
  }, 250)
  if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

const userKey = (jid) => digitsOf(jid) || String(jid || '')

export const addLog = (groupId, entry) => {
  const data = load()
  if (!data.logs[groupId]) data.logs[groupId] = []
  data.logs[groupId].unshift({
    time: Date.now(),
    ...entry
  })
  data.logs[groupId] = data.logs[groupId].slice(0, 80)
  save()
}

export const getLogs = (groupId, limit = 12) => {
  const data = load()
  return (data.logs[groupId] || []).slice(0, limit)
}

export const formatLogs = (groupId, limit = 12) => {
  const rows = getLogs(groupId, limit)
  if (!rows.length) return 'Tidak ada log keamanan.'
  return ['*Security Logs*', '', ...rows.map((row, i) =>
    `${i + 1}. [${formatWhen(row.time)}] ${row.action}${row.user ? ` | ${row.user}` : ''}${row.detail ? ` | ${row.detail}` : ''}`
  )].join('\n')
}

export const getWarnings = (groupId, userJid) => {
  const data = load()
  return data.warnings[groupId]?.[userKey(userJid)] || 0
}

export const addWarning = (groupId, userJid, reason = '') => {
  const data = load()
  if (!data.warnings[groupId]) data.warnings[groupId] = {}
  const key = userKey(userJid)
  data.warnings[groupId][key] = (data.warnings[groupId][key] || 0) + 1
  save()
  addLog(groupId, { action: 'WARN', user: key, detail: reason })
  return data.warnings[groupId][key]
}

export const resetWarnings = (groupId, userJid) => {
  const data = load()
  if (!data.warnings[groupId]) return 0
  const key = userKey(userJid)
  delete data.warnings[groupId][key]
  save()
  addLog(groupId, { action: 'WARN RESET', user: key })
  return 0
}

export const isMuted = (groupId, userJid) => {
  const data = load()
  const until = data.mutes[groupId]?.[userKey(userJid)] || 0
  if (!until) return false
  if (until !== true && until < Date.now()) {
    unmuteUser(groupId, userJid)
    return false
  }
  return true
}

export const muteUser = (groupId, userJid, durationMs = 0) => {
  const data = load()
  if (!data.mutes[groupId]) data.mutes[groupId] = {}
  data.mutes[groupId][userKey(userJid)] = durationMs ? Date.now() + durationMs : true
  save()
  addLog(groupId, { action: 'MUTE', user: userKey(userJid), detail: durationMs ? `${Math.round(durationMs / 60000)}m` : 'permanent' })
}

export const unmuteUser = (groupId, userJid) => {
  const data = load()
  if (!data.mutes[groupId]) return
  delete data.mutes[groupId][userKey(userJid)]
  save()
  addLog(groupId, { action: 'UNMUTE', user: userKey(userJid) })
}

export const isLocked = (groupId) => {
  const data = load()
  const lock = data.locks[groupId]
  if (!lock) return false
  if (lock.until && lock.until < Date.now()) {
    clearLock(groupId)
    return false
  }
  return true
}

export const getLock = (groupId) => load().locks[groupId] || null

export const setLock = (groupId, until, reason = 'manual') => {
  const data = load()
  data.locks[groupId] = { until: until || 0, reason, created: Date.now() }
  save()
  addLog(groupId, { action: 'LOCK', detail: until ? formatWhen(until) : 'permanent' })
  scheduleLockEnd(groupId)
}

export const clearLock = (groupId) => {
  const data = load()
  delete data.locks[groupId]
  save()
  const timer = lockTimers.get(groupId)
  if (timer) {
    clearTimeout(timer)
    lockTimers.delete(groupId)
  }
  addLog(groupId, { action: 'UNLOCK' })
}

export const setSchedule = (groupId, time, mode = 'lock') => {
  const data = load()
  data.schedules[groupId] = { time, mode, created: Date.now() }
  save()
  addLog(groupId, { action: 'SCHEDULE', detail: `${mode} ${time}` })
}

export const clearSchedule = (groupId) => {
  const data = load()
  delete data.schedules[groupId]
  save()
  addLog(groupId, { action: 'SCHEDULE CLEAR' })
}

export const getSchedule = (groupId) => load().schedules[groupId] || null

export const listSchedules = () => load().schedules

export const setMonitor = (groupId, enabled) => {
  const data = load()
  if (enabled) data.monitors[groupId] = { enabled: true, since: Date.now() }
  else delete data.monitors[groupId]
  save()
  return Boolean(enabled)
}

export const isMonitored = (groupId) => Boolean(load().monitors[groupId]?.enabled)

export const listMonitors = () => Object.keys(load().monitors)

const applyLockState = async (groupId, locked) => {
  if (!sockRef) return
  try {
    await sockRef.groupSettingUpdate(groupId, locked ? 'announcement' : 'not_announcement')
  } catch (err) {
    logger.warn(`Lock apply failed ${groupId}: ${err.message}`)
  }
}

const scheduleLockEnd = (groupId) => {
  const existing = lockTimers.get(groupId)
  if (existing) clearTimeout(existing)
  const lock = getLock(groupId)
  if (!lock?.until) return
  const wait = lock.until - Date.now()
  if (wait <= 0) {
    clearLock(groupId)
    applyLockState(groupId, false)
    return
  }
  const timer = setTimeout(() => {
    lockTimers.delete(groupId)
    clearLock(groupId)
    applyLockState(groupId, false)
    if (sockRef) {
      sockRef.sendMessage(groupId, { text: 'Grup dibuka otomatis (jadwal lock selesai).' }).catch(() => {})
    }
  }, Math.min(wait, 2147483647))
  if (typeof timer.unref === 'function') timer.unref()
  lockTimers.set(groupId, timer)
}

const tickSchedules = async () => {
  if (!sockRef) return
  const now = new Date()
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const schedules = listSchedules()
  for (const [groupId, item] of Object.entries(schedules)) {
    if (!item?.time || item.time !== hhmm) continue
    const stamp = `${groupId}:${hhmm}:${now.toDateString()}`
    if (scheduleTimers.get(stamp)) continue
    scheduleTimers.set(stamp, true)
    try {
      if (item.mode === 'unlock') {
        clearLock(groupId)
        await applyLockState(groupId, false)
        await sockRef.sendMessage(groupId, { text: `Grup dibuka sesuai jadwal ${item.time}.` })
      } else {
        setLock(groupId, 0, `schedule ${item.time}`)
        await applyLockState(groupId, true)
        await sockRef.sendMessage(groupId, { text: `Grup dikunci sesuai jadwal ${item.time}.` })
      }
    } catch (err) {
      logger.warn(`Schedule tick failed ${groupId}: ${err.message}`)
    }
  }
}

export const bindModeration = (conn) => {
  sockRef = conn
  const data = load()
  for (const groupId of Object.keys(data.locks || {})) scheduleLockEnd(groupId)
  if (!schedulerStarted) {
    schedulerStarted = true
    const timer = setInterval(tickSchedules, 30 * 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

export const recordCallHit = (userJid) => {
  const data = load()
  const key = userKey(userJid)
  const now = Date.now()
  const entry = data.callHits[key] || { count: 0, start: now }
  if (now - entry.start > 10 * 60 * 1000) {
    entry.count = 0
    entry.start = now
  }
  entry.count += 1
  data.callHits[key] = entry
  save()
  return entry.count
}

export default {
  addLog,
  getLogs,
  formatLogs,
  getWarnings,
  addWarning,
  resetWarnings,
  isMuted,
  muteUser,
  unmuteUser,
  isLocked,
  getLock,
  setLock,
  clearLock,
  setSchedule,
  clearSchedule,
  getSchedule,
  listSchedules,
  setMonitor,
  isMonitored,
  listMonitors,
  bindModeration,
  recordCallHit
}
