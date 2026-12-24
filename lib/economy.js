/**
 * lib/economy.js
 * Coin economy: wallet, bank, daily streak, work/fish/mine, games, transfers, shop.
 * Storage: database/economy.json (debounced atomic writes). Every operation here is synchronous,
 * so two commands can never interleave on the same balance.
 * The shop pays out through lib/limitPremium.js (limit / premium for ONE user key).
 */
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'
import logger from './print.js'
import limitPremium from './limitPremium.js'

const FILE = path.resolve(process.cwd(), config.economyStorePath || './database/economy.json')
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

// ───────────── settings (owner can override any value with .eco set <path> <value>) ─────────────
export const DEFAULTS = {
  currency: '🪙',
  daily: { base: 100, step: 10, max: 300, graceHours: 48 },
  work: { cdMin: 120, min: 20, max: 60 },
  fish: { cdMin: 30, min: 0, max: 80, emptyChance: 0.2 },
  mine: { cdMin: 45, min: 10, max: 150, jackpot: 400, jackpotChance: 0.05 },
  earnCapPerDay: 1500,
  coinflip: { maxBet: 500, cdSec: 10, winChance: 0.48 },
  slots: { maxBet: 500, cdSec: 15, pairMultiplier: 1.4 },
  give: { taxPercent: 5, min: 10, maxPerDay: 1000, minAccountDays: 3, minCommands: 20 },
  rob: { cdMin: 60, successChance: 0.4, minTarget: 100, minRobber: 150, maxSteal: 300, finePercent: 20, immuneMin: 30 },
  games: { coinflip: true, slots: true, rob: false, work: true, fish: true, mine: true, give: true },
  shop: {
    limit20: { name: '+20 limit', price: 200, reward: { limit: 20 }, dailyMax: 5, active: true },
    limit100: { name: '+100 limit', price: 800, reward: { limit: 100 }, dailyMax: 3, active: true },
    prem1d: { name: 'Premium 1 day', price: 1500, reward: { premium: '1d' }, dailyMax: 1, active: true },
    prem7d: { name: 'Premium 7 days', price: 8000, reward: { premium: '7d' }, dailyMax: 1, active: true },
    title: { name: 'Custom title (use .settitle)', price: 3000, reward: { titleToken: 1 }, dailyMax: 1, active: true }
  }
}

const clone = (o) => JSON.parse(JSON.stringify(o))
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x)
const merge = (base, over) => {
  if (!isObj(over)) return base
  for (const [k, v] of Object.entries(over)) base[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v
  return base
}

// ───────────── storage ─────────────
const state = { loaded: false, timer: null, data: { version: 1, users: {}, overrides: {}, log: [] }, settings: clone(DEFAULTS) }

const load = () => {
  if (state.loaded) return state.data
  state.loaded = true
  try {
    if (fs.existsSync(FILE)) {
      const p = JSON.parse(fs.readFileSync(FILE, 'utf8'))
      state.data = { version: 1, users: p.users || {}, overrides: p.overrides || {}, log: Array.isArray(p.log) ? p.log : [] }
    }
  } catch (err) {
    logger.warn(`[Economy] Could not read store: ${err.message}`)
  }
  state.settings = merge(clone(DEFAULTS), clone(state.data.overrides))
  return state.data
}

export const flush = () => {
  if (!state.loaded) return
  if (state.timer) { clearTimeout(state.timer); state.timer = null }
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    const tmp = `${FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state.data), 'utf8')
    fs.renameSync(tmp, FILE)
  } catch (err) {
    logger.error(`[Economy] Could not write store: ${err.message}`)
  }
}

const save = () => {
  load()
  if (state.timer) return
  state.timer = setTimeout(() => { state.timer = null; flush() }, 800)
  state.timer.unref?.()
}

if (!global.__sazikiEconomyHooks) {
  global.__sazikiEconomyHooks = true
  process.once('exit', () => flush())
}

export const settings = () => { load(); return state.settings }

/** path like "daily.base" or "shop.prem1d.price"; value is parsed as JSON when possible */
export const setSetting = (dotted, raw) => {
  load()
  const parts = String(dotted).split('.').filter(Boolean)
  if (!parts.length) throw new Error('Empty path')
  let ref = state.settings
  for (const p of parts.slice(0, -1)) {
    if (!isObj(ref[p])) throw new Error(`Unknown setting: ${dotted}`)
    ref = ref[p]
  }
  const last = parts.at(-1)
  if (!(last in ref)) throw new Error(`Unknown setting: ${dotted}`)
  let value = raw
  try { value = JSON.parse(raw) } catch {}
  if (typeof ref[last] !== typeof value) throw new Error(`Expected a ${typeof ref[last]} for ${dotted}`)
  if (typeof value === 'number' && (!Number.isFinite(value) || value < 0)) throw new Error('The number must be 0 or more')
  ref[last] = value
  let o = state.data.overrides
  for (const p of parts.slice(0, -1)) o = o[p] ||= {}
  o[last] = value
  save()
  return value
}

export const resetSettings = () => {
  load()
  state.data.overrides = {}
  state.settings = clone(DEFAULTS)
  save()
}

// ───────────── helpers ─────────────
const dayKey = () => new Date(Date.now()).toISOString().slice(0, 10)
const int = (n) => Math.max(0, Math.floor(Number(n) || 0))
const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1))
export const fmt = (n) => `${int(n).toLocaleString('en-US')} ${settings().currency}`

const logEntry = (key, type, amount, extra = '') => {
  const d = load()
  d.log.push({ t: Date.now(), k: key, type, amount, extra })
  if (d.log.length > 300) d.log.splice(0, d.log.length - 300)
}

export const getUser = (key, name = '') => {
  const d = load()
  let u = d.users[key]
  if (!u) {
    u = d.users[key] = { coins: 0, bank: 0, streak: 0, lastDaily: 0, cd: {}, earned: { day: '', amount: 0 }, sent: { day: '', amount: 0 }, bought: {}, titleTokens: 0, title: '', name: '', since: Date.now(), cmds: 0, robbedAt: 0 }
  }
  if (name) u.name = String(name).slice(0, 40)
  return u
}

export const touch = (key, name) => {
  const u = getUser(key, name)
  u.cmds++
  save()
  return u
}

const cooldownLeft = (u, name, ms) => {
  const left = (u.cd[name] || 0) + ms - Date.now()
  return left > 0 ? left : 0
}

const roll = (u, which, ms) => {
  u.cd[which] = Date.now()
  return ms
}

const earnedToday = (u) => {
  if (u.earned.day !== dayKey()) u.earned = { day: dayKey(), amount: 0 }
  return u.earned.amount
}

/** Adds coins that count toward the daily earning cap. Returns how much was really granted. */
const earn = (key, u, amount, type) => {
  const cap = settings().earnCapPerDay
  const left = Math.max(0, cap - earnedToday(u))
  const granted = Math.min(int(amount), left)
  u.coins += granted
  u.earned.amount += granted
  if (granted) logEntry(key, type, granted)
  save()
  return granted
}

/** Uncapped credit (codes, missions, owner gifts). */
export const addCoins = (key, amount, type = 'credit') => {
  const u = getUser(key)
  const n = int(amount)
  u.coins += n
  if (n) logEntry(key, type, n)
  save()
  return u.coins
}

export const takeCoins = (key, amount, type = 'debit') => {
  const u = getUser(key)
  const n = Math.min(int(amount), u.coins)
  u.coins -= n
  if (n) logEntry(key, type, -n)
  save()
  return n
}

export const setCoins = (key, amount) => {
  const u = getUser(key)
  u.coins = int(amount)
  logEntry(key, 'set', u.coins)
  save()
  return u.coins
}

export const resetUser = (key) => {
  const d = load()
  delete d.users[key]
  save()
}

const blocked = (name) => (settings().games[name] ? null : { ok: false, reason: 'disabled', message: 'This feature is turned off by the owner.' })
const wait = (ms) => ({ ok: false, reason: 'cooldown', wait: ms, message: `Wait ${limitPremium.formatDuration(ms)} before using this again.` })
const capHit = { ok: false, reason: 'cap', message: 'You reached the daily earning limit. Come back tomorrow.' }

// ───────────── earning ─────────────
export const claimDaily = (key) => {
  const s = settings().daily
  const u = getUser(key)
  const left = cooldownLeft(u, 'daily', DAY)
  if (left) return wait(left)
  const since = Date.now() - u.lastDaily
  u.streak = u.lastDaily && since <= s.graceHours * HOUR ? u.streak + 1 : 1
  u.lastDaily = Date.now()
  u.cd.daily = Date.now()
  const amount = Math.min(s.max, s.base + (u.streak - 1) * s.step)
  earn(key, u, amount, 'daily')
  return { ok: true, amount, streak: u.streak, balance: u.coins }
}

const jobResult = (key, name, text, cdMs, amount) => {
  const u = getUser(key)
  const left = cooldownLeft(u, name, cdMs)
  if (left) return wait(left)
  roll(u, name, cdMs)
  if (amount > 0 && earnedToday(u) >= settings().earnCapPerDay) { u.cd[name] = 0; return capHit }
  const granted = amount > 0 ? earn(key, u, amount, name) : 0
  save()
  return { ok: true, amount: granted, balance: u.coins, text }
}

const WORK_JOBS = ['fixed a neighbor\'s wifi', 'delivered pizzas', 'washed cars', 'tutored a student', 'designed a logo', 'sold mint tea at the market', 'repaired a phone', 'walked dogs']
export const doWork = (key) => {
  const b = blocked('work'); if (b) return b
  const s = settings().work
  return jobResult(key, 'work', WORK_JOBS[rand(0, WORK_JOBS.length - 1)], s.cdMin * MIN, rand(s.min, s.max))
}

const FISH = ['an old boot', 'a sardine', 'a tuna', 'a crab', 'a sea bass', 'a golden fish']
export const doFish = (key) => {
  const b = blocked('fish'); if (b) return b
  const s = settings().fish
  const empty = Math.random() < s.emptyChance
  const amount = empty ? 0 : rand(Math.max(1, s.min), s.max)
  return jobResult(key, 'fish', empty ? 'nothing, the fish got away' : FISH[rand(1, FISH.length - 1)], s.cdMin * MIN, amount)
}

export const doMine = (key) => {
  const b = blocked('mine'); if (b) return b
  const s = settings().mine
  const jackpot = Math.random() < s.jackpotChance
  return jobResult(key, 'mine', jackpot ? 'a DIAMOND vein (jackpot)' : 'iron and coal', s.cdMin * MIN, jackpot ? s.jackpot : rand(s.min, s.max))
}

// ───────────── bank ─────────────
export const deposit = (key, amount) => {
  const u = getUser(key)
  const n = amount === 'all' ? u.coins : int(amount)
  if (n <= 0) return { ok: false, message: 'Enter a valid amount.' }
  if (n > u.coins) return { ok: false, message: `You only have ${fmt(u.coins)} in your wallet.` }
  u.coins -= n
  u.bank += n
  save()
  return { ok: true, amount: n, wallet: u.coins, bank: u.bank }
}

export const withdraw = (key, amount) => {
  const u = getUser(key)
  const n = amount === 'all' ? u.bank : int(amount)
  if (n <= 0) return { ok: false, message: 'Enter a valid amount.' }
  if (n > u.bank) return { ok: false, message: `You only have ${fmt(u.bank)} in the bank.` }
  u.bank -= n
  u.coins += n
  save()
  return { ok: true, amount: n, wallet: u.coins, bank: u.bank }
}

// ───────────── games ─────────────
const parseBet = (u, raw, max) => {
  const n = raw === 'all' ? Math.min(u.coins, max) : int(raw)
  if (n <= 0) return { error: 'Enter a bet, for example 50.' }
  if (n > max) return { error: `Maximum bet is ${fmt(max)}.` }
  if (n > u.coins) return { error: `You only have ${fmt(u.coins)}.` }
  return { n }
}

export const coinflip = (key, rawBet, side) => {
  const b = blocked('coinflip'); if (b) return b
  const s = settings().coinflip
  const u = getUser(key)
  const left = cooldownLeft(u, 'coinflip', s.cdSec * 1000)
  if (left) return wait(left)
  const bet = parseBet(u, rawBet, s.maxBet)
  if (bet.error) return { ok: false, message: bet.error }
  const pick = /^t/i.test(side) ? 'tails' : 'heads'
  u.cd.coinflip = Date.now()
  const win = Math.random() < s.winChance
  const result = win ? pick : pick === 'heads' ? 'tails' : 'heads'
  u.coins += win ? bet.n : -bet.n
  logEntry(key, 'coinflip', win ? bet.n : -bet.n)
  save()
  return { ok: true, win, result, pick, bet: bet.n, balance: u.coins }
}

const SYMBOLS = [['🍒', 30, 3], ['🍋', 25, 4], ['🍇', 20, 5], ['🔔', 12, 8], ['💎', 8, 15], ['7️⃣', 5, 30]]
const spinSymbol = () => {
  let r = Math.random() * 100
  for (const s of SYMBOLS) { r -= s[1]; if (r < 0) return s }
  return SYMBOLS[0]
}

export const slots = (key, rawBet) => {
  const b = blocked('slots'); if (b) return b
  const s = settings().slots
  const u = getUser(key)
  const left = cooldownLeft(u, 'slots', s.cdSec * 1000)
  if (left) return wait(left)
  const bet = parseBet(u, rawBet, s.maxBet)
  if (bet.error) return { ok: false, message: bet.error }
  u.cd.slots = Date.now()
  const reels = [spinSymbol(), spinSymbol(), spinSymbol()]
  const names = reels.map((r) => r[0])
  let payout = 0
  if (names[0] === names[1] && names[1] === names[2]) payout = bet.n * reels[0][2]
  else if (names[0] === names[1] || names[1] === names[2] || names[0] === names[2]) payout = Math.floor(bet.n * s.pairMultiplier)
  u.coins += payout - bet.n
  logEntry(key, 'slots', payout - bet.n)
  save()
  return { ok: true, reels: names, bet: bet.n, payout, net: payout - bet.n, balance: u.coins }
}

// ───────────── transfers and robbery ─────────────
export const give = (fromKey, toKey, rawAmount) => {
  const b = blocked('give'); if (b) return b
  const s = settings().give
  if (fromKey === toKey) return { ok: false, message: 'You cannot send coins to yourself.' }
  const from = getUser(fromKey)
  const ageDays = (Date.now() - from.since) / DAY
  if (ageDays < s.minAccountDays || from.cmds < s.minCommands) {
    return { ok: false, message: `New accounts cannot send coins yet (needs ${s.minAccountDays} days and ${s.minCommands} commands used).` }
  }
  const n = int(rawAmount)
  if (n < s.min) return { ok: false, message: `Minimum transfer is ${fmt(s.min)}.` }
  if (n > from.coins) return { ok: false, message: `You only have ${fmt(from.coins)} in your wallet.` }
  if (from.sent.day !== dayKey()) from.sent = { day: dayKey(), amount: 0 }
  if (from.sent.amount + n > s.maxPerDay) return { ok: false, message: `Daily transfer limit is ${fmt(s.maxPerDay)} (you can still send ${fmt(Math.max(0, s.maxPerDay - from.sent.amount))}).` }
  const tax = Math.floor((n * s.taxPercent) / 100)
  const to = getUser(toKey)
  from.coins -= n
  from.sent.amount += n
  to.coins += n - tax
  logEntry(fromKey, 'give', -n, toKey)
  logEntry(toKey, 'receive', n - tax, fromKey)
  save()
  return { ok: true, amount: n, tax, received: n - tax, balance: from.coins }
}

export const rob = (fromKey, victimKey) => {
  const b = blocked('rob'); if (b) return b
  const s = settings().rob
  if (fromKey === victimKey) return { ok: false, message: 'You cannot rob yourself.' }
  const thief = getUser(fromKey)
  const victim = getUser(victimKey)
  const left = cooldownLeft(thief, 'rob', s.cdMin * MIN)
  if (left) return wait(left)
  if (thief.coins < s.minRobber) return { ok: false, message: `You need at least ${fmt(s.minRobber)} in your wallet to try.` }
  if (victim.coins < s.minTarget) return { ok: false, message: 'That user has too little in their wallet.' }
  if (Date.now() - victim.robbedAt < s.immuneMin * MIN) return { ok: false, message: 'That user was robbed recently and is protected for now.' }
  thief.cd.rob = Date.now()
  if (Math.random() < s.successChance) {
    const take = Math.min(s.maxSteal, Math.floor(victim.coins * (rand(10, 25) / 100)))
    victim.coins -= take
    victim.robbedAt = Date.now()
    thief.coins += take
    logEntry(fromKey, 'rob', take, victimKey)
    logEntry(victimKey, 'robbed', -take, fromKey)
    save()
    return { ok: true, success: true, amount: take, balance: thief.coins }
  }
  const fine = Math.min(thief.coins, Math.max(1, Math.floor((thief.coins * s.finePercent) / 100)))
  thief.coins -= fine
  logEntry(fromKey, 'rob_fail', -fine)
  save()
  return { ok: true, success: false, amount: fine, balance: thief.coins }
}

// ───────────── shop ─────────────
export const shopItems = () => Object.entries(settings().shop).filter(([, v]) => v.active).map(([id, v]) => ({ id, ...v }))

export const buy = (key, id) => {
  const item = settings().shop[String(id).toLowerCase()]
  if (!item || !item.active) return { ok: false, message: 'Item not found. Use the shop list.' }
  const u = getUser(key)
  const day = dayKey()
  const bought = (u.bought[day] ||= {})
  for (const d of Object.keys(u.bought)) if (d !== day) delete u.bought[d]
  const itemId = String(id).toLowerCase()
  if (item.dailyMax && (bought[itemId] || 0) >= item.dailyMax) return { ok: false, message: `You can buy this ${item.dailyMax} time(s) per day.` }
  if (u.coins < item.price) return { ok: false, message: `You need ${fmt(item.price - u.coins)} more.` }
  u.coins -= item.price
  bought[itemId] = (bought[itemId] || 0) + 1
  logEntry(key, 'buy', -item.price, itemId)
  if (item.reward.limit) limitPremium.addLimit(key, item.reward.limit)
  if (item.reward.premium) limitPremium.grantPremium(key, item.reward.premium, 'Economy shop')
  if (item.reward.titleToken) u.titleTokens += item.reward.titleToken
  limitPremium.flushStoreSync()
  save()
  return { ok: true, item, balance: u.coins, summary: limitPremium.getStatusSummary(key, false) }
}

export const setTitle = (key, text) => {
  const u = getUser(key)
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t) return { ok: false, message: 'Write the title you want.' }
  if (t.length > 20) return { ok: false, message: 'Maximum 20 characters.' }
  if (/[*_~`>]|https?:|@/.test(t)) return { ok: false, message: 'Titles cannot contain links, mentions or formatting characters.' }
  if (u.titleTokens < 1) return { ok: false, message: 'You need to buy the title item first.' }
  u.titleTokens--
  u.title = t
  save()
  return { ok: true, title: t }
}

// ───────────── views ─────────────
export const leaderboard = (n = 10) =>
  Object.entries(load().users)
    .map(([key, u]) => ({ key, name: u.name, title: u.title, total: u.coins + u.bank }))
    .filter((x) => x.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, n)

export const stats = () => {
  const users = Object.values(load().users)
  const total = users.reduce((a, u) => a + u.coins + u.bank, 0)
  const top = leaderboard(5)
  return { users: users.length, total, avg: users.length ? Math.round(total / users.length) : 0, top }
}

export const recentLog = (n = 15, key = '') => load().log.filter((x) => !key || x.k === key).slice(-n)

export default {
  DEFAULTS, settings, setSetting, resetSettings, flush, fmt, getUser, touch,
  addCoins, takeCoins, setCoins, resetUser,
  claimDaily, doWork, doFish, doMine, deposit, withdraw, coinflip, slots, give, rob,
  shopItems, buy, setTitle, leaderboard, stats, recentLog
}
