/**
 * lib/rewards.js
 * Missions (tasks users complete to earn limit / premium) and redeem codes.
 * Storage: database/rewards.json (debounced atomic writes).
 * Rewards are applied through lib/limitPremium.js to ONE user key only.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import config from '../config.js'
import logger from './print.js'
import limitPremium from './limitPremium.js'
import economy from './economy.js'

const FILE = path.resolve(process.cwd(), config.rewardsStorePath || './database/rewards.json')

const state = { loaded: false, timer: null, data: { version: 1, codes: {}, missions: {}, submissions: {}, seq: { mission: 0, submission: 0 } } }

const load = () => {
  if (state.loaded) return state.data
  state.loaded = true
  try {
    if (fs.existsSync(FILE)) {
      const p = JSON.parse(fs.readFileSync(FILE, 'utf8'))
      state.data = {
        version: 1,
        codes: p.codes || {},
        missions: p.missions || {},
        submissions: p.submissions || {},
        seq: { mission: p.seq?.mission || 0, submission: p.seq?.submission || 0 }
      }
    }
  } catch (err) {
    logger.warn(`[Rewards] Could not read store: ${err.message}`)
  }
  return state.data
}

export const flush = () => {
  if (!state.loaded) return
  if (state.timer) { clearTimeout(state.timer); state.timer = null }
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    const tmp = `${FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state.data, null, 2), 'utf8')
    fs.renameSync(tmp, FILE)
  } catch (err) {
    logger.error(`[Rewards] Could not write store: ${err.message}`)
  }
}

const save = () => {
  load()
  if (state.timer) return
  state.timer = setTimeout(() => { state.timer = null; flush() }, 600)
  state.timer.unref?.()
}

if (!global.__sazikiRewardsHooks) {
  global.__sazikiRewardsHooks = true
  process.once('exit', () => flush())
}

// ───────────── reward spec ─────────────
/** "limit=50", "prem=3d", "limit=50,prem=3d" -> { limit: 50, premium: '3d' } or null */
export const parseReward = (input) => {
  const reward = {}
  for (const part of String(input || '').split(/[,+\s]+/).filter(Boolean)) {
    const m = /^(limit|lim|points|pts|coins?|prem|premium)[=:](.+)$/i.exec(part)
    if (!m) return null
    const kind = m[1].toLowerCase()
    if (kind === 'coin' || kind === 'coins') {
      const n = Math.floor(Number(m[2]))
      if (!Number.isFinite(n) || n <= 0 || n > 1000000) return null
      reward.coins = n
    } else if (kind.startsWith('p') && kind !== 'points' && kind !== 'pts') {
      if (!limitPremium.parseDuration(m[2])) return null
      reward.premium = m[2].toLowerCase()
    } else {
      const n = Math.floor(Number(m[2]))
      if (!Number.isFinite(n) || n <= 0 || n > 100000) return null
      reward.limit = n
    }
  }
  return reward.limit || reward.premium || reward.coins ? reward : null
}

export const rewardLabel = (r) => {
  const parts = []
  if (r?.limit) parts.push(`+${r.limit} limit`)
  if (r?.coins) parts.push(`+${r.coins} 🪙`)
  if (r?.premium) parts.push(`Premium ${limitPremium.parseDuration(r.premium)?.label || r.premium}`)
  return parts.join(' & ') || 'nothing'
}

/** Applies a reward to exactly one user key. */
export const applyReward = (userKey, reward, source = 'Reward') => {
  if (!userKey) throw new Error('missing user')
  if (reward.limit) limitPremium.addLimit(userKey, reward.limit)
  if (reward.coins) economy.addCoins(userKey, reward.coins, source)
  if (reward.premium) limitPremium.grantPremium(userKey, reward.premium, source)
  limitPremium.flushStoreSync()
  return limitPremium.getStatusSummary(userKey, false)
}

// ───────────── time helpers ─────────────
export const parseExpiry = (input) => {
  const d = limitPremium.parseDuration(input)
  return d && !d.permanent ? Date.now() + d.ms : null
}

const expired = (x) => Boolean(x.expiresAt && Date.now() >= x.expiresAt)

// ───────────── codes ─────────────
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const randomCode = () => {
  let s = ''
  const bytes = crypto.randomBytes(8)
  for (let i = 0; i < 8; i++) s += ALPHABET[bytes[i] % ALPHABET.length]
  return `${s.slice(0, 4)}-${s.slice(4)}`
}

export const normalizeCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9-]/g, '')

/** maxUses: how many different users may redeem it (0 = unlimited). Each user can redeem a code once. */
export const createCode = ({ reward, maxUses = 1, expiresAt = null, custom = '', note = '', by = 'owner' }) => {
  const d = load()
  let code = normalizeCode(custom)
  if (custom && code.length < 4) throw new Error('Custom code must be at least 4 characters (letters, digits, dash).')
  if (!code) {
    do { code = randomCode() } while (d.codes[code])
  } else if (d.codes[code]) {
    throw new Error('That code already exists.')
  }
  d.codes[code] = { code, reward, maxUses: Math.max(0, Math.floor(maxUses)), usedBy: {}, expiresAt, note: String(note).slice(0, 80), active: true, createdAt: Date.now(), createdBy: by }
  save()
  return d.codes[code]
}

export const listCodes = () => Object.values(load().codes)
export const getCode = (c) => load().codes[normalizeCode(c)] || null
export const deleteCode = (c) => {
  const d = load()
  const k = normalizeCode(c)
  if (!d.codes[k]) return false
  delete d.codes[k]
  save()
  return true
}
export const setCodeActive = (c, active) => {
  const code = getCode(c)
  if (!code) return null
  code.active = active
  save()
  return code
}

export const codeUses = (c) => Object.keys(c.usedBy).length

export const redeemCode = (userKey, rawCode) => {
  const code = getCode(rawCode)
  if (!code || !code.active) return { ok: false, reason: 'invalid', message: 'Invalid code.' }
  if (expired(code)) return { ok: false, reason: 'expired', message: 'This code has expired.' }
  if (code.usedBy[userKey]) return { ok: false, reason: 'already', message: 'You already used this code.' }
  if (code.maxUses > 0 && codeUses(code) >= code.maxUses) return { ok: false, reason: 'full', message: 'This code reached its limit of users.' }
  code.usedBy[userKey] = Date.now()
  save()
  const summary = applyReward(userKey, code.reward, `Code ${code.code}`)
  return { ok: true, reward: code.reward, summary, code }
}

// ───────────── missions ─────────────
/**
 * type:
 *   claim  - the user just claims it (once per user)
 *   answer - the user submits an answer, checked automatically (answers: string[])
 *   proof  - the user submits proof, the owner approves or rejects
 * maxWinners: 0 = unlimited
 */
export const createMission = ({ title, type, reward, answers = [], maxWinners = 0, expiresAt = null, by = 'owner' }) => {
  const d = load()
  const id = ++d.seq.mission
  d.missions[id] = { id, title: String(title).slice(0, 200), type, reward, answers, maxWinners: Math.max(0, Math.floor(maxWinners)), doneBy: {}, expiresAt, active: true, createdAt: Date.now(), createdBy: by }
  save()
  return d.missions[id]
}

export const getMission = (id) => load().missions[Number(id)] || null
export const listMissions = () => Object.values(load().missions)
export const deleteMission = (id) => {
  const d = load()
  if (!d.missions[Number(id)]) return false
  delete d.missions[Number(id)]
  for (const s of Object.values(d.submissions)) if (s.missionId === Number(id) && s.status === 'pending') s.status = 'cancelled'
  save()
  return true
}
export const setMissionActive = (id, active) => {
  const m = getMission(id)
  if (!m) return null
  m.active = active
  save()
  return m
}

export const missionWinners = (m) => Object.keys(m.doneBy).length
export const missionOpen = (m) => m.active && !expired(m) && (m.maxWinners === 0 || missionWinners(m) < m.maxWinners)

const normAnswer = (s) =>
  String(s || '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const complete = (m, userKey) => {
  m.doneBy[userKey] = Date.now()
  save()
  return applyReward(userKey, m.reward, `Mission #${m.id}`)
}

const pendingFor = (missionId, userKey) =>
  Object.values(load().submissions).find((s) => s.missionId === missionId && s.userKey === userKey && s.status === 'pending')

/** Handles claim / answer / proof. `proof` returns a pending submission for the owner. */
export const submitMission = (userKey, missionId, text = '', extra = {}) => {
  const m = getMission(missionId)
  if (!m) return { ok: false, message: 'Mission not found.' }
  if (m.doneBy[userKey]) return { ok: false, message: 'You already completed this mission.' }
  if (!m.active || expired(m)) return { ok: false, message: 'This mission is closed.' }
  if (m.maxWinners > 0 && missionWinners(m) >= m.maxWinners) return { ok: false, message: 'This mission already has all its winners.' }

  if (m.type === 'claim') return { ok: true, done: true, mission: m, summary: complete(m, userKey) }

  if (m.type === 'answer') {
    if (!text.trim()) return { ok: false, message: 'Write your answer after the mission number.' }
    const given = normAnswer(text)
    if (!m.answers.some((a) => normAnswer(a) === given)) return { ok: false, message: 'Wrong answer. Try again.' }
    return { ok: true, done: true, mission: m, summary: complete(m, userKey) }
  }

  // proof
  if (pendingFor(m.id, userKey)) return { ok: false, message: 'Your proof is already waiting for review.' }
  const d = load()
  const id = ++d.seq.submission
  d.submissions[id] = { id, missionId: m.id, userKey, jid: extra.jid || '', text: String(text).slice(0, 500), status: 'pending', at: Date.now() }
  save()
  return { ok: true, done: false, mission: m, submission: d.submissions[id] }
}

export const listPending = () => Object.values(load().submissions).filter((s) => s.status === 'pending')
export const getSubmission = (id) => load().submissions[Number(id)] || null

export const reviewSubmission = (id, approve) => {
  const s = getSubmission(id)
  if (!s || s.status !== 'pending') return { ok: false, message: 'No pending submission with that number.' }
  const m = getMission(s.missionId)
  if (!approve) {
    s.status = 'rejected'
    save()
    return { ok: true, submission: s, mission: m, approved: false }
  }
  if (!m) { s.status = 'cancelled'; save(); return { ok: false, message: 'The mission no longer exists.' } }
  if (m.doneBy[s.userKey]) { s.status = 'approved'; save(); return { ok: false, message: 'That user already completed it.' } }
  if (m.maxWinners > 0 && missionWinners(m) >= m.maxWinners) return { ok: false, message: 'The mission has no winner slots left.' }
  s.status = 'approved'
  const summary = complete(m, s.userKey)
  return { ok: true, submission: s, mission: m, approved: true, summary }
}

export default {
  parseReward, rewardLabel, applyReward, parseExpiry, flush,
  createCode, listCodes, getCode, deleteCode, setCodeActive, codeUses, redeemCode, normalizeCode,
  createMission, getMission, listMissions, deleteMission, setMissionActive, missionWinners, missionOpen,
  submitMission, listPending, getSubmission, reviewSubmission
}
