/**
 * plugins/dmguard.js
 * Private chat protection. The bot does not work in private chat for normal users.
 *
 *   message 1  -> simple notice: the bot does not work in private, join the bot groups
 *   message 2  -> final warning (next message means block + removal)
 *   message 3  -> user is BLOCKED and REMOVED from every group the bot is in (and removed again if they rejoin)
 *
 * Exempt: owners (config.ownerNumbers) and numbers added with `.dmguard allow`.
 * A burst of messages counts as ONE strike (see gap), messages older than 2 minutes never count.
 *
 * Owner commands (alias: dmprotect, pvguard):
 *   .dmguard                      status
 *   .dmguard on | off
 *   .dmguard max <1-10>           strikes before the ban (default 3)
 *   .dmguard gap <seconds>        minimum time between two strikes (default 45)
 *   .dmguard decay <days>         strikes expire after N days without messages (default 30, 0 = never)
 *   .dmguard list                 warned and banned users
 *   .dmguard ban <number>         ban + block + remove from all groups right now
 *   .dmguard unban <number>       unblock and reset
 *   .dmguard reset <number>       reset strikes only
 *   .dmguard sweep                remove all banned users again from every group (use after making the bot admin)
 *   .dmguard allow <number> | disallow <number>
 *   .dmguard link add <url> | link remove <n> | link list    extra group links shown in the notice
 * Group links of database/joingate.json are shown automatically.
 * Store: database/dmguard.json
 */
import fs from 'node:fs'
import path from 'node:path'

const STORE_FILE = path.join(process.cwd(), 'database', 'dmguard.json')
const JOINGATE_FILE = path.join(process.cwd(), 'database', 'joingate.json')
const STALE_MS = 2 * 60 * 1000

const okMsg = (t) => `〘 ✓ 〙 *${t}*`
const errMsg = (t) => `〘 ✕ 〙 *${t}*`
const warnMsg = (t) => `〘 ⚠ 〙 *${t}*`
const hint = (t) => `▷ _${t}_`
const sec = (t) => `✦ *${t}*`

const digits = (v) => String(v || '').split('@')[0].split(':')[0].replace(/\D/g, '')
const validNumber = (v) => { const d = digits(v); return d.length >= 7 && d.length <= 15 ? d : '' }
const codeFrom = (text) => /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{10,40})/.exec(String(text || ''))?.[1] || ''
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ───────────── store ─────────────
let state = null
let saveTimer = null
const load = () => {
  if (state) return state
  let raw = {}
  try { raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) } catch { /* first run */ }
  state = {
    enabled: raw.enabled !== false,
    max: Math.min(10, Math.max(1, Math.floor(Number(raw.max)) || 3)),
    gapSec: Math.min(3600, Math.max(5, Math.floor(Number(raw.gapSec)) || 45)),
    decayDays: Number.isFinite(Number(raw.decayDays)) ? Math.max(0, Math.floor(Number(raw.decayDays))) : 30,
    allow: Array.isArray(raw.allow) ? raw.allow.map(digits).filter(Boolean) : [],
    links: Array.isArray(raw.links) ? raw.links.map(String).filter(Boolean) : [],
    users: raw.users && typeof raw.users === 'object' ? raw.users : {},
    stats: { warned: Number(raw.stats?.warned) || 0, banned: Number(raw.stats?.banned) || 0, kicked: Number(raw.stats?.kicked) || 0 }
  }
  return state
}
const saveNow = () => {
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true })
    const tmp = `${STORE_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(load(), null, 2))
    fs.renameSync(tmp, STORE_FILE)
  } catch { /* ignore */ }
}
const save = () => {
  if (saveTimer) return
  saveTimer = setTimeout(() => { saveTimer = null; saveNow() }, 600)
  saveTimer.unref?.()
}

// ───────────── identity ─────────────
const idsOfMessage = (m) => [...new Set([m.senderPn, m.senderLid, m.sender, m.chat, m.key?.participantPn, m.key?.senderPn].map(digits).filter(Boolean))]

const findRecord = (ids) => {
  const s = load()
  for (const [key, rec] of Object.entries(s.users)) {
    if ((rec.ids || []).some((x) => ids.includes(x))) return { key, rec }
  }
  return null
}

const getOrCreate = (ids, name) => {
  const found = findRecord(ids)
  if (found) {
    found.rec.ids = [...new Set([...(found.rec.ids || []), ...ids])]
    if (name) found.rec.name = String(name).slice(0, 40)
    return found
  }
  const key = ids[0]
  load().users[key] = { ids: [...ids], name: String(name || '').slice(0, 40), strikes: 0, lastStrikeAt: 0, lastSeenAt: 0, banned: false, bannedAt: 0, removed: 0, jid: '' }
  return { key, rec: load().users[key] }
}

const ownerDigits = (cfg) => (cfg?.ownerNumbers || []).map(digits).filter(Boolean)
const isOwnerMsg = (m, cfg) => {
  if (m?.senderIsOwner) return true
  const owners = ownerDigits(cfg)
  return [m?.senderPn, m?.sender, m?.key?.participantPn, m?.key?.senderPn, m?.key?.participant]
    .filter((v) => v && !String(v).endsWith('@lid')).map(digits).some((n) => owners.includes(n))
}

const msgTimeMs = (m) => {
  const t = m.messageTimestamp ?? m.raw?.messageTimestamp ?? m.timestamp
  const n = Number(t && typeof t === 'object' ? (t.low ?? t.toNumber?.()) : t)
  if (!n) return Date.now()
  return n < 1e12 ? n * 1000 : n
}

const IGNORE_TYPES = /protocol|reaction|senderkeydistribution|pollupdate|keepinchat|encreaction/i

// ───────────── group tools ─────────────
const allGroups = async (conn) => {
  try { return Object.values((await conn.groupFetchAllParticipating?.()) || {}) } catch { return [] }
}

const botIds = (conn) => new Set([conn.user?.id, conn.user?.lid, conn.user?.pn, conn.user?.jid].map(digits).filter(Boolean))

const extraIds = async (conn, ids) => {
  const out = new Set(ids)
  try {
    const map = conn.signalRepository?.lidMapping
    for (const id of ids) {
      if (map?.getLIDForPN) { const l = digits(await map.getLIDForPN(`${id}@s.whatsapp.net`)); if (l) out.add(l) }
      if (map?.getPNForLID) { const p = digits(await map.getPNForLID(`${id}@lid`)); if (p) out.add(p) }
    }
  } catch { /* mapping is optional */ }
  return out
}

const partIds = (p) => [p?.id, p?.lid, p?.jid, p?.pn, p?.phoneNumber].map(digits).filter(Boolean)
const isAdmin = (p) => Boolean(p?.admin) || p?.isAdmin === true || p?.isSuperAdmin === true

/** Removes the user from every group where the bot is admin. Returns { removed, failed, names }. */
export const removeEverywhere = async (conn, ids) => {
  const set = await extraIds(conn, ids)
  const me = botIds(conn)
  const res = { removed: 0, failed: 0, names: [] }
  for (const g of await allGroups(conn)) {
    const parts = g.participants || []
    const target = parts.find((p) => partIds(p).some((x) => set.has(x)))
    if (!target) continue
    const bot = parts.find((p) => partIds(p).some((x) => me.has(x)))
    if (!isAdmin(bot) || isAdmin(target)) { res.failed++; continue }
    try {
      await conn.groupParticipantsUpdate(g.id, [target.id], 'remove')
      res.removed++
      res.names.push(g.subject || g.id)
      await sleep(700)
    } catch { res.failed++ }
  }
  return res
}

const blockJid = async (conn, jids) => {
  let blocked = false
  for (const jid of [...new Set(jids.filter(Boolean))]) {
    try { await conn.updateBlockStatus(jid, 'block'); blocked = true } catch { /* try next */ }
  }
  return blocked
}

const notifyOwners = async (conn, cfg, text) => {
  for (const n of ownerDigits(cfg)) {
    try { await conn.sendMessage(`${n}@s.whatsapp.net`, { text }) } catch { /* owner may be unreachable */ }
  }
}

// ───────────── messages ─────────────
const linkList = () => {
  const s = load()
  const codes = new Set()
  for (const l of s.links) { const c = codeFrom(l); if (c) codes.add(c) }
  try {
    const j = JSON.parse(fs.readFileSync(JOINGATE_FILE, 'utf8'))
    for (const g of j.groups || []) { const c = g?.code || codeFrom(g?.link); if (c) codes.add(c) }
  } catch { /* joingate not used */ }
  return [...codes].slice(0, 6).map((c) => `https://chat.whatsapp.com/${c}`)
}

const noticeText = (left) => {
  const links = linkList()
  return [
    warnMsg('PRIVATE CHAT NOTICE'), '',
    '> ✦ This bot does NOT work in private chat.',
    '> ✦ Please join the bot groups and use the commands there.',
    ...(links.length ? ['', sec('Bot groups'), ...links.map((l) => `◈ ${l}`)] : []),
    '', hint(`Do not message the bot in private again (${left} warning${left === 1 ? '' : 's'} left before a ban).`)
  ].join('\n')
}

const finalText = () => [
  warnMsg('FINAL WARNING'), '',
  '> ✦ The bot does NOT work in private chat.',
  '> ✦ Your next message will get you BLOCKED and REMOVED from all the bot groups.',
  '', hint('Use the commands inside the bot groups only.')
].join('\n')

const banText = () => [
  errMsg('YOU HAVE BEEN BLOCKED'), '',
  '> ✦ You ignored the warnings and kept messaging the bot in private.',
  '> ✦ You are now blocked and removed from all the bot groups.'
].join('\n')

// ───────────── core ─────────────
const doBan = async (conn, cfg, rec, chatJid, reason) => {
  const s = load()
  rec.banned = true
  rec.bannedAt = Date.now()
  rec.jid = chatJid || rec.jid
  s.stats.banned++
  save()
  const result = await removeEverywhere(conn, rec.ids)
  rec.removed = result.removed
  s.stats.kicked += result.removed
  save()
  const jids = [chatJid, ...(rec.ids || []).map((d) => `${d}@s.whatsapp.net`)]
  const blocked = await blockJid(conn, jids)
  await notifyOwners(conn, cfg, [
    sec('DM GUARD: USER BANNED'), '',
    `> ◈ User: +${rec.ids?.[0] || '?'}${rec.name ? ` (${rec.name})` : ''}`,
    `> ◈ Reason: ${reason}`,
    `> ◈ Blocked: ${blocked ? 'yes' : 'failed'}`,
    `> ◈ Removed from groups: ${result.removed}${result.failed ? ` (could not remove from ${result.failed}: bot not admin or target is admin)` : ''}`,
    ...(result.names.length ? [`> ◈ ${result.names.slice(0, 8).join(', ')}`] : []),
    '', hint('.dmguard unban <number> to undo, .dmguard sweep to retry the removal')
  ].join('\n'))
  return { result, blocked }
}

const hooked = new WeakSet()
const hookEvents = (conn, cfg) => {
  if (!conn?.ev || hooked.has(conn)) return
  hooked.add(conn)
  conn.ev.on('group-participants.update', async (u) => {
    try {
      if (!load().enabled || !u || !['add', 'invite', 'request-accepted'].includes(u.action)) return
      const banned = Object.values(load().users).filter((r) => r.banned)
      if (!banned.length) return
      const gids = (u.participants || []).map((p) => (typeof p === 'string' ? p : p?.id))
      for (const pid of gids) {
        const pd = digits(pid)
        const rec = banned.find((r) => (r.ids || []).includes(pd))
        if (!rec) continue
        await sleep(1500)
        try { await conn.groupParticipantsUpdate(u.id, [pid], 'remove'); load().stats.kicked++; save() } catch { /* bot not admin */ }
      }
    } catch { /* ignore */ }
  })
}

/** Called for every message before commands. Returns true when the message must not reach any command. */
const guard = async (conn, m, ctx) => {
  const cfg = ctx?.config
  hookEvents(conn, cfg)
  const s = load()
  if (!s.enabled) return false
  if (m.fromMe || m.isGroup || m.isStatus || m.isNewsletter || m.isBroadcast) return false
  if (m.isPrivate === false) return false
  if (!/@(s\.whatsapp\.net|lid)$/.test(String(m.chat || ''))) return false
  if (IGNORE_TYPES.test(String(m.mtype || ''))) return false
  if (isOwnerMsg(m, cfg)) return false

  const ids = idsOfMessage(m)
  if (!ids.length) return false
  if (ids.some((d) => s.allow.includes(d))) return false

  const { rec } = getOrCreate(ids, m.pushName)
  const now = Date.now()

  // banned users: stay silent, make sure they stay blocked
  if (rec.banned) {
    blockJid(conn, [m.chat]).catch(() => {})
    return true
  }

  // old backlog messages (bot was offline): ignore, never punish
  if (now - msgTimeMs(m) > STALE_MS) return true

  // strikes expire
  if (s.decayDays > 0 && rec.strikes > 0 && now - (rec.lastSeenAt || 0) > s.decayDays * 86400000) rec.strikes = 0
  rec.lastSeenAt = now

  // inside the gap after a strike: same burst, no new strike, no reply
  if (rec.lastStrikeAt && now - rec.lastStrikeAt < s.gapSec * 1000) { save(); return true }

  rec.strikes++
  rec.lastStrikeAt = now
  rec.jid = m.chat
  save()

  const reply = (text) => conn.sendMessage(m.chat, { text }, { quoted: m.raw }).catch(() => conn.sendMessage(m.chat, { text }).catch(() => {}))

  if (rec.strikes >= s.max) {
    await reply(banText())
    await doBan(conn, cfg, rec, m.chat, `ignored ${s.max - 1} warning${s.max - 1 === 1 ? '' : 's'}`)
    return true
  }
  s.stats.warned++
  save()
  await reply(rec.strikes === s.max - 1 ? finalText() : noticeText(s.max - rec.strikes))
  return true
}

// ───────────── owner command ─────────────
const parseTarget = (m, arg) => {
  const q = m.quoted?.sender || m.quoted?.participant
  return validNumber(arg) || validNumber(m.mentionedJid?.[0]) || validNumber(q)
}

const statusText = () => {
  const s = load()
  const users = Object.values(s.users)
  return [
    sec('DM GUARD'), '',
    `> ◈ Status: ${s.enabled ? 'ON' : 'OFF'}`,
    `> ◈ Strikes before ban: ${s.max} (notice${s.max > 2 ? ` x${s.max - 2}` : ''}${s.max > 1 ? ', final warning' : ''}, then ban)`,
    `> ◈ Gap between strikes: ${s.gapSec}s`,
    `> ◈ Strikes expire after: ${s.decayDays ? `${s.decayDays} days` : 'never'}`,
    `> ◈ Warned (total): ${s.stats.warned}   Banned: ${s.stats.banned}   Kicked: ${s.stats.kicked}`,
    `> ◈ Now: ${users.filter((u) => u.banned).length} banned, ${users.filter((u) => !u.banned && u.strikes > 0).length} warned`,
    `> ◈ Allowed numbers: ${s.allow.length}   Extra links: ${s.links.length}   Group links shown: ${linkList().length}`,
    '', hint('on | off | max | gap | decay | list | ban | unban | reset | sweep | allow | disallow | link')
  ].join('\n')
}

const handler = async (m, ctx = {}) => {
  const { conn, isOwner } = ctx
  const quoted = m.raw || m
  const reply = (text) => conn.sendMessage(m.chat, { text }, { quoted })
  const pfx = ctx.usedPrefix || '.'
  if (!isOwner) return reply(errMsg('Owner only'))
  hookEvents(conn, ctx.config)
  const s = load()
  const args = Array.isArray(ctx.args) ? ctx.args.map(String) : String(ctx.text || '').split(/\s+/).filter(Boolean)
  const sub = (args[0] || 'status').toLowerCase()
  const rest = args.slice(1)

  if (sub === 'status') return reply(statusText())
  if (sub === 'on' || sub === 'off') { s.enabled = sub === 'on'; saveNow(); return reply(okMsg(`DM guard ${sub.toUpperCase()}`)) }
  if (sub === 'max') {
    const n = Math.floor(Number(rest[0]))
    if (!n || n < 1 || n > 10) return reply(warnMsg(`Usage: ${pfx}dmguard max <1-10>`))
    s.max = n; saveNow(); return reply(okMsg(`Ban after ${n} message${n === 1 ? '' : 's'}`))
  }
  if (sub === 'gap') {
    const n = Math.floor(Number(rest[0]))
    if (!n || n < 5 || n > 3600) return reply(warnMsg(`Usage: ${pfx}dmguard gap <5-3600 seconds>`))
    s.gapSec = n; saveNow(); return reply(okMsg(`Gap set to ${n}s`))
  }
  if (sub === 'decay') {
    const n = Math.floor(Number(rest[0]))
    if (!Number.isFinite(n) || n < 0 || n > 365 || rest[0] === undefined) return reply(warnMsg(`Usage: ${pfx}dmguard decay <0-365 days> (0 = never)`))
    s.decayDays = n; saveNow(); return reply(okMsg(n ? `Strikes expire after ${n} days` : 'Strikes never expire'))
  }
  if (sub === 'list') {
    const rows = Object.values(s.users).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0)).slice(0, 20)
    if (!rows.length) return reply(okMsg('Nobody has messaged the bot in private yet'))
    return reply([sec('DM GUARD USERS'), '', ...rows.map((u) => `${u.banned ? '⛔' : '⚠'} +${u.ids?.[0]}${u.name ? ` (${u.name})` : ''} - ${u.banned ? `banned, removed from ${u.removed} groups` : `${u.strikes} strike${u.strikes === 1 ? '' : 's'}`}`)].join('\n'))
  }
  if (['ban', 'unban', 'reset', 'allow', 'disallow'].includes(sub)) {
    const num = parseTarget(m, rest[0])
    if (!num) return reply(warnMsg(`Usage: ${pfx}dmguard ${sub} <number>`))
    if (sub === 'allow') { if (!s.allow.includes(num)) s.allow.push(num); saveNow(); return reply(okMsg(`+${num} is allowed in private`)) }
    if (sub === 'disallow') { s.allow = s.allow.filter((x) => x !== num); saveNow(); return reply(okMsg(`+${num} is no longer allowed`)) }
    const ids = [...(await extraIds(conn, [num]))]
    const { rec } = getOrCreate(ids, '')
    if (sub === 'reset') { rec.strikes = 0; rec.lastStrikeAt = 0; saveNow(); return reply(okMsg(`Strikes of +${num} reset`)) }
    if (sub === 'unban') {
      rec.banned = false; rec.strikes = 0; rec.lastStrikeAt = 0; saveNow()
      for (const d of ids) { try { await conn.updateBlockStatus(`${d}@s.whatsapp.net`, 'unblock') } catch { /* not blocked */ } }
      if (rec.jid) { try { await conn.updateBlockStatus(rec.jid, 'unblock') } catch { /* ignore */ } }
      return reply(okMsg(`+${num} unbanned and unblocked`))
    }
    if (ownerDigits(ctx.config).includes(num)) return reply(errMsg('That is an owner number'))
    const { result, blocked } = await doBan(conn, ctx.config, rec, rec.jid || `${num}@s.whatsapp.net`, 'manual ban by owner')
    return reply(okMsg(`+${num} banned`) + `\n> ◈ Blocked: ${blocked ? 'yes' : 'failed'}\n> ◈ Removed from ${result.removed} group${result.removed === 1 ? '' : 's'}${result.failed ? ` (${result.failed} failed)` : ''}`)
  }
  if (sub === 'sweep') {
    const banned = Object.values(s.users).filter((u) => u.banned)
    if (!banned.length) return reply(okMsg('No banned users'))
    let removed = 0; let failed = 0
    for (const u of banned) { const r = await removeEverywhere(conn, u.ids); removed += r.removed; failed += r.failed; u.removed = (u.removed || 0) + r.removed }
    s.stats.kicked += removed; saveNow()
    return reply(okMsg('Sweep finished') + `\n> ◈ Banned users: ${banned.length}\n> ◈ Removed: ${removed}${failed ? `\n> ◈ Failed: ${failed} (bot not admin there)` : ''}`)
  }
  if (sub === 'link') {
    const act = (rest[0] || 'list').toLowerCase()
    if (act === 'add') {
      const c = codeFrom(rest[1])
      if (!c) return reply(warnMsg(`Usage: ${pfx}dmguard link add https://chat.whatsapp.com/...`))
      const url = `https://chat.whatsapp.com/${c}`
      if (!s.links.includes(url)) s.links.push(url)
      saveNow(); return reply(okMsg('Link added'))
    }
    if (act === 'remove') {
      const i = Math.floor(Number(rest[1])) - 1
      if (!(i >= 0 && i < s.links.length)) return reply(warnMsg(`Usage: ${pfx}dmguard link remove <n>`))
      s.links.splice(i, 1); saveNow(); return reply(okMsg('Link removed'))
    }
    const all = linkList()
    return reply([sec('LINKS SHOWN IN THE NOTICE'), '', ...(all.length ? all.map((l, i) => `${i + 1}. ${l}`) : ['(none)']), '', hint('Links from the join gate are included automatically.')].join('\n'))
  }
  return reply(statusText())
}

handler.before = async (conn, m, ctx) => {
  try {
    return await guard(conn, m, ctx)
  } catch (err) {
    // a guard failure must never open the door for a banned user or crash the bot
    return false
  }
}

handler.help = ['dmguard (owner)']
handler.tags = ['owner']
handler.command = ['dmguard', 'dmprotect', 'pvguard']
handler.description = 'Private chat protection: warn, final warning, block and remove from all groups'
handler.owner = true

export default handler
