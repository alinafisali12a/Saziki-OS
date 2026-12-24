/**
 * plugins/joingate.js  (strict version)
 * Force-join gate. Every command is checked live: the user must be a member of ALL required groups.
 *
 * NO exceptions: every command, every user (the owner too). Only .joincheck / .reqjoin pass, so you can never lock yourself out.
 *
 * Required groups live in database/joingate.json. You can add them with commands or edit the file:
 *   { "enabled": true, "mode": "strict", "groups": [ { "link": "https://chat.whatsapp.com/XXXX" } ] }
 * (a group can be given as "link", "code" or "jid"; names and ids are filled in automatically)
 *
 * Owner commands (same for .joincheck and .reqjoin)
 *   .joincheck on            turn the gate ON; the bot joins/reads every group and starts monitoring
 *   .joincheck off
 *   .joincheck status        gate state + every group (members, bot admin, readable or not)
 *   .joincheck add <link>    add a required group      .joincheck remove <number>
 *   .joincheck list          the groups
 *   .joincheck mode strict|lenient    strict: a group the bot cannot read counts as NOT joined
 *   .joincheck scope all|private      where the gate applies
 *   .joincheck refresh       renew invite links (bot must be admin)
 *   .joincheck stats
 * Everybody else: .joincheck = live membership check (the "Joining check" button).
 */
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'
import logger from '../lib/print.js'
import limitPremium from '../lib/limitPremium.js'

const FILE = path.resolve(process.cwd(), config.joinGateStorePath || './database/joingate.json')
const META_TTL = 10 * 1000 // membership data is never older than this (and is refreshed instantly on join/leave events)
const LINK_TTL = 30 * 60 * 1000
const RESOLVE_RETRY = 60 * 1000
const GATE_GAP_PRIVATE = 5 * 1000
const GATE_GAP_GROUP = 30 * 1000
const OWNER_WARN_GAP = 60 * 60 * 1000
const MAX_URL_BUTTONS = 5
const CHECK = 'joincheck'

const okMsg = (t) => `〘 ✓ 〙 *${t}*`
const errMsg = (t) => `〘 ✕ 〙 *${t}*`
const warnMsg = (t) => `〘 ⚠ 〙 *${t}*`
const hint = (t) => `▷ _${t}_`
const sec = (t) => `✦ *${t}*`

const digits = (v) => String(v || '').split('@')[0].split(':')[0].replace(/\D/g, '')
const codeFrom = (text) => /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{10,40})/.exec(String(text || ''))?.[1] || ''

// ───────────── storage (database/joingate.json, reloaded when the file changes) ─────────────
const state = { loaded: false, timer: null, mtime: 0, lastStat: 0, data: null }
const fresh = () => ({ enabled: false, scope: 'all', mode: 'strict', groups: [], stats: { blocked: 0, passed: 0 } })

const normalizeData = (p = {}) => {
  const d = fresh()
  d.enabled = p.enabled === true
  d.scope = p.scope === 'private' ? 'private' : 'all'
  d.mode = p.mode === 'lenient' ? 'lenient' : 'strict'
  d.stats = { blocked: Number(p.stats?.blocked) || 0, passed: Number(p.stats?.passed) || 0 }
  d.groups = (Array.isArray(p.groups) ? p.groups : [])
    .map((g) => (typeof g === 'string' ? (g.includes('@g.us') ? { jid: g } : { link: g }) : g))
    .filter((g) => g && typeof g === 'object')
    .map((g) => ({
      jid: String(g.jid || '').includes('@g.us') ? String(g.jid) : '',
      code: g.code || codeFrom(g.link || ''),
      name: String(g.name || '').slice(0, 40),
      addedAt: g.addedAt || Date.now()
    }))
    .filter((g) => g.jid || g.code)
  return d
}

const load = () => {
  const now = Date.now()
  if (state.loaded && now - state.lastStat < 1000) return state.data
  state.lastStat = now
  try {
    const mtime = fs.existsSync(FILE) ? fs.statSync(FILE).mtimeMs : 0
    if (!state.loaded || (mtime && mtime !== state.mtime && !state.timer)) {
      state.data = normalizeData(mtime ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {})
      state.mtime = mtime
    }
  } catch (err) {
    logger.warn(`[JoinGate] Could not read ${FILE}: ${err.message}`)
    state.data ||= fresh()
  }
  state.loaded = true
  return state.data
}

const flush = () => {
  if (!state.loaded) return
  if (state.timer) { clearTimeout(state.timer); state.timer = null }
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    const tmp = `${FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state.data, null, 2), 'utf8')
    fs.renameSync(tmp, FILE)
    state.mtime = fs.statSync(FILE).mtimeMs
  } catch (err) {
    logger.error(`[JoinGate] Could not write store: ${err.message}`)
  }
}

const save = () => {
  load()
  if (state.timer) return
  state.timer = setTimeout(() => { state.timer = null; flush() }, 500)
  state.timer.unref?.()
}

if (!global.__sazikiJoinGateHooks) {
  global.__sazikiJoinGateHooks = true
  process.once('exit', () => flush())
}

// ───────────── runtime caches ─────────────
const metaCache = new Map() // jid -> { at, participants }
const linkAt = new Map()
const resolveAt = new Map()
const gateAt = new Map()
const ownerWarnAt = new Map()
const hooked = new WeakSet()

const hookEvents = (conn) => {
  if (hooked.has(conn) || !conn?.ev?.on) return
  hooked.add(conn)
  try {
    conn.ev.on('group-participants.update', (u) => { if (u?.id) metaCache.delete(u.id) })
  } catch {}
}

const getHandlerModule = async () => {
  try { return await import('../handler.js') } catch { return null }
}

// ───────────── groups ─────────────
const linkOf = (g) => (g.code ? `https://chat.whatsapp.com/${g.code}` : '')

/** Fills jid/name for groups that were given only as a link. */
async function resolveGroups(conn) {
  const d = load()
  for (const g of d.groups) {
    if (g.jid) continue
    if (Date.now() - (resolveAt.get(g.code) || 0) < RESOLVE_RETRY) continue
    resolveAt.set(g.code, Date.now())
    try {
      const info = await conn.groupGetInviteInfo(g.code)
      if (info?.id) { g.jid = info.id; g.name ||= String(info.subject || 'Group').slice(0, 40); save() }
    } catch (err) {
      logger.warn(`[JoinGate] Could not resolve ${linkOf(g)}: ${err?.message || err}`)
    }
  }
}

async function readParticipants(conn, jid, { force = false } = {}) {
  const hit = metaCache.get(jid)
  if (!force && hit && Date.now() - hit.at < META_TTL) return hit.participants
  let meta = null
  try { meta = await conn.groupMetadata(jid) } catch {}
  if (!meta && typeof conn.getGroupMetadata === 'function') meta = await conn.getGroupMetadata(jid, true).catch(() => null)
  if (!meta?.participants?.length) { metaCache.delete(jid); return null }
  const g = load().groups.find((x) => x.jid === jid)
  if (g && meta.subject && g.name !== String(meta.subject).slice(0, 40)) { g.name = String(meta.subject).slice(0, 40); save() }
  metaCache.set(jid, { at: Date.now(), participants: meta.participants })
  return meta.participants
}

const participantMatches = (p, set) =>
  [p?.id, p?.lid, p?.jid, p?.pn, p?.phoneNumber].map(digits).filter(Boolean).some((x) => set.has(x))

export function userDigitSet(m) {
  return new Set([m.senderPn, m.sender, m.senderLid, m.key?.participant, m.key?.participantPn, m.key?.participantLid].map(digits).filter(Boolean))
}

async function lidOf(conn, m, set) {
  if (m.senderPn && !m.senderLid && conn.signalRepository?.lidMapping?.getLIDForPN) {
    try {
      const lid = digits(await conn.signalRepository.lidMapping.getLIDForPN(`${digits(m.senderPn)}@s.whatsapp.net`))
      if (lid) set.add(lid)
    } catch {}
  }
}

/** true = member, false = not a member, null = the bot cannot read the group */
async function membership(conn, set, g, force = false) {
  if (!g.jid) return null
  const list = await readParticipants(conn, g.jid, { force })
  if (!list) return null
  return list.some((p) => participantMatches(p, set))
}

const ownerJids = () => (config.ownerNumbers || []).map((n) => `${digits(n)}@s.whatsapp.net`)

async function warnOwner(conn, g, why) {
  const key = g.jid || g.code
  if (Date.now() - (ownerWarnAt.get(key) || 0) < OWNER_WARN_GAP) return
  ownerWarnAt.set(key, Date.now())
  const text = `${warnMsg('Join gate problem')}\n> ◈ ${why}: *${g.name || linkOf(g)}*\n${hint('In strict mode users stay blocked until the bot can read this group. Add the bot to it, or use .joincheck mode lenient')}`
  for (const jid of ownerJids()) await conn.sendMessage(jid, { text }).catch(() => {})
}

/** Live check for one user. Strict mode: an unreadable group counts as NOT joined. */
export async function checkUser(conn, m, { force = false } = {}) {
  const d = load()
  hookEvents(conn)
  await resolveGroups(conn)
  const set = userDigitSet(m)
  await lidOf(conn, m, set)
  const joined = []
  const missing = []
  const unreadable = []
  for (const g of d.groups) {
    let r = await membership(conn, set, g, force)
    if (r === false && !force) r = await membership(conn, set, g, true) // never block on stale data
    if (r === true) joined.push(g)
    else if (r === false) missing.push(g)
    else {
      unreadable.push(g)
      warnOwner(conn, g, g.jid ? 'The bot cannot read the members of' : 'Could not resolve the link of').catch(() => {})
      if (d.mode === 'strict') missing.push(g)
    }
  }
  return { joined, missing, unreadable }
}

async function freshLink(conn, g) {
  if (g.jid && Date.now() - (linkAt.get(g.jid) || 0) > LINK_TTL) {
    linkAt.set(g.jid, Date.now())
    try {
      const code = await conn.groupInviteCode(g.jid)
      if (code && code !== g.code) { g.code = code; save() }
    } catch {} // bot is not admin: keep the stored code
  }
  return linkOf(g)
}

// ───────────── gate message ─────────────
async function sendGate(conn, m, missing, joined, prefix) {
  const links = []
  for (const g of missing) links.push({ g, url: await freshLink(conn, g) })
  const text = [
    '⌘ *JOIN REQUIRED* ⌘', '',
    warnMsg('Join our groups to use the bot'), '',
    ...(joined.length ? [sec('JOINED'), ...joined.map((g) => `> ✅ ${g.name || 'Group'}`), ''] : []),
    sec('YOU STILL NEED TO JOIN'),
    ...links.map((x, i) => `> ${i + 1}. *${x.g.name || 'Group'}*\n>    ${x.url || '(link unavailable, ask the admin)'}`),
    '', hint(`After joining, press "Joining check" or send ${prefix}${CHECK}`)
  ].join('\n')
  const nativeFlow = [
    ...links.filter((x) => x.url).slice(0, MAX_URL_BUTTONS).map((x, i) => ({ text: `Join ${x.g.name || i + 1}`.slice(0, 24), url: x.url })),
    { text: 'Joining check', id: `${prefix}${CHECK}` }
  ]
  try {
    await conn.sendButton(m.chat, { text, footer: '✦ Membership check', nativeFlow }, m.raw)
  } catch (err) {
    logger.warn(`[JoinGate] buttons failed: ${err?.message || err}`)
    await conn.sendMessage(m.chat, { text }, { quoted: m.raw })
  }
}

// ───────────── the gate (runs before every command) ─────────────
const interactiveText = (m) =>
  m?.message?.buttonsResponseMessage?.selectedButtonId ||
  m?.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
  m?.message?.templateButtonReplyMessage?.selectedId ||
  m?.text ||
  ''

/** Is this message a bot command? Unknown index = treat it as a command (strict). */
function looksLikeCommand(mod, text, prefix) {
  const rest = text.slice(prefix.length).trim()
  const word = rest.split(/\s+/)[0]?.toLowerCase()
  if (!word) return { is: false, word: '' }
  const index = mod?.getCommands?.()
  if (!index) return { is: true, word }
  if (index.has(word)) return { is: true, word }
  for (const entry of mod.getPlugins?.()?.values?.() || []) {
    for (const c of entry.commands || []) if (c instanceof RegExp && c.test(rest)) return { is: true, word }
  }
  return { is: false, word }
}

export async function gate(conn, m) {
  const d = load()
  if (!d.enabled || !d.groups.length) return false
  if (m.fromMe || m.isStatus || m.isBroadcast || m.isNewsletter) return false
  if (d.scope === 'private' && m.isGroup) return false

  const text = String(interactiveText(m) || '').trim()
  if (!text) return false
  const prefixes = [...new Set([config.prefix, ...(config.commandPrefixes || [])])].filter(Boolean).sort((a, b) => b.length - a.length)
  const prefix = prefixes.find((p) => text.startsWith(p))
  if (!prefix) return false

  const mod = await getHandlerModule()
  const { is, word } = looksLikeCommand(mod, text, prefix)
  if (!is) return false
  if (word === CHECK || word === 'checkjoin' || word === 'reqjoin' || word === 'forcejoin') return false

  const { joined, missing } = await checkUser(conn, m)
  if (!missing.length) { d.stats.passed++; save(); return false }

  d.stats.blocked++
  save()
  const key = `${userDigitSet(m).values().next().value || m.sender}:${m.chat}`
  if (Date.now() - (gateAt.get(key) || 0) >= (m.isGroup ? GATE_GAP_GROUP : GATE_GAP_PRIVATE)) {
    gateAt.set(key, Date.now())
    await sendGate(conn, m, missing, joined, prefix).catch((err) => logger.warn(`[JoinGate] gate reply failed: ${err?.message || err}`))
  }
  return true // the command is blocked
}

// ───────────── monitoring start ─────────────
/** Makes sure the bot is inside every required group and can read it. Returns report lines. */
async function startMonitoring(conn) {
  const d = load()
  hookEvents(conn)
  await resolveGroups(conn)
  const botSet = new Set([conn.user?.id, conn.user?.lid, conn.user?.pn].map(digits).filter(Boolean))
  const lines = []
  let problems = 0
  for (const g of d.groups) {
    let list = g.jid ? await readParticipants(conn, g.jid, { force: true }) : null
    let joinedNow = false
    if (!list && g.code) {
      try { await conn.groupAcceptInvite(g.code); joinedNow = true; await new Promise((r) => setTimeout(r, 1500)) } catch {}
      if (!g.jid) { resolveAt.delete(g.code); await resolveGroups(conn) }
      list = g.jid ? await readParticipants(conn, g.jid, { force: true }) : null
    }
    if (!list) { problems++; lines.push(`> ❌ ${g.name || linkOf(g) || g.jid} — bot cannot read it`); continue }
    const bot = list.find((p) => participantMatches(p, botSet))
    const admin = bot?.admin === 'admin' || bot?.admin === 'superadmin'
    if (admin) await freshLink(conn, g)
    lines.push(`> ✅ ${g.name} — ${list.length} members • bot admin: ${admin ? 'yes' : 'no'}${joinedNow ? ' • bot just joined' : ''}`)
  }
  return { lines, problems }
}

// ───────────── commands ─────────────
async function cmdCheck(conn, m, prefix) {
  const reply = (t) => conn.sendMessage(m.chat, { text: t }, { quoted: m.raw })
  const d = load()
  if (!d.groups.length) return reply(okMsg('No groups are required right now'))
  const { joined, missing } = await checkUser(conn, m, { force: true })
  if (!missing.length) return reply([okMsg('VERIFIED'), '', ...joined.map((g) => `> ✅ ${g.name}`), '', hint('You can use the bot now. Send your command again.')].join('\n'))
  return sendGate(conn, m, missing, joined, prefix)
}

const adminHelp = (p) =>
  [
    '⌘ *JOIN GATE* ⌘', '',
    sec('MAIN'),
    `> ◈ ${p}joincheck on | off | status`,
    `> ◈ ${p}joincheck add <invite link>`,
    `> ◈ ${p}joincheck list | remove <number>`, '',
    sec('STRICTNESS'),
    `> ◈ ${p}joincheck mode strict|lenient`,
    `> ◈ ${p}joincheck scope all|private`,
    '',
    sec('OTHER'),
    `> ◈ ${p}joincheck refresh | stats`,
    hint('Groups are stored in database/joingate.json')
  ].join('\n')

async function cmdAdmin(conn, m, args, prefix) {
  const reply = (t) => conn.sendMessage(m.chat, { text: t }, { quoted: m.raw })
  const d = load()
  const sub = String(args[0] || '').toLowerCase()

  if (sub === 'on') {
    if (!d.groups.length) return reply(errMsg('No groups yet') + `\n> ◈ ${prefix}joincheck add <invite link>  first, then ${prefix}joincheck on`)
    d.enabled = true
    save(); flush()
    const wait = await reply(`〘 ⏳ 〙 *Gate ON, checking ${d.groups.length} group(s)*`)
    const { lines, problems } = await startMonitoring(conn)
    flush()
    return reply([okMsg('JOIN GATE IS ON (STRICT)'), '', `> ✦ *Mode:* ${d.mode} • *Scope:* ${d.scope}`, `> ✦ *Monitoring:* ${d.groups.length} group(s), every command is checked live`, '', ...lines, ...(problems ? ['', warnMsg(`${problems} group(s) unreadable: ${d.mode === 'strict' ? 'users are blocked until the bot is inside them' : 'skipped (lenient)'}`)] : [])].join('\n'))
  }
  if (sub === 'off') { d.enabled = false; save(); flush(); return reply(okMsg('JOIN GATE IS OFF') + `\n> ◈ Everybody can use the bot`) }

  if (sub === 'add') {
    const code = codeFrom(args.slice(1).join(' '))
    if (!code) return reply(errMsg('Invalid link') + `\n> ◈ Example: ${prefix}joincheck add https://chat.whatsapp.com/XXXXXXXXXXXX`)
    let info
    try { info = await conn.groupGetInviteInfo(code) } catch (e) { return reply(errMsg('Could not read the link') + `\n> ◈ ${String(e?.message || e).slice(0, 150)}\n${hint('The link may be revoked or expired')}`) }
    if (!info?.id) return reply(errMsg('Could not read the group from this link'))
    if (d.groups.some((g) => g.jid === info.id || g.code === code)) return reply(warnMsg('This group is already in the list'))
    d.groups.push({ jid: info.id, code, name: String(info.subject || 'Group').slice(0, 40), addedAt: Date.now() })
    save(); flush()
    const g = d.groups.at(-1)
    let list = await readParticipants(conn, g.jid, { force: true })
    let joinedNow = false
    if (!list) {
      try { await conn.groupAcceptInvite(code); joinedNow = true; await new Promise((r) => setTimeout(r, 1500)) } catch (e) {
        return reply([okMsg('GROUP SAVED'), `> ✦ ${g.name}`, '', warnMsg('The bot is not inside it and could not join'), `> ◈ ${String(e?.message || e).slice(0, 120)}`, hint('Add the bot to the group manually. Until then strict mode blocks users once the gate is ON.')].join('\n'))
      }
      list = await readParticipants(conn, g.jid, { force: true })
    }
    const botSet = new Set([conn.user?.id, conn.user?.lid, conn.user?.pn].map(digits).filter(Boolean))
    const bot = list?.find((p) => participantMatches(p, botSet))
    const admin = bot?.admin === 'admin' || bot?.admin === 'superadmin'
    return reply([okMsg('GROUP ADDED'), '', `> ✦ *Name:* ${g.name}`, `> ✦ *Members:* ${list?.length ?? '?'}`, `> ✦ *Bot admin:* ${admin ? 'yes' : 'no'}${joinedNow ? '\n> ✦ The bot joined the group' : ''}`, ...(d.enabled ? [] : ['', hint(`Then turn the gate on: ${prefix}joincheck on`)]), ...(admin ? [] : ['', hint('Make the bot admin so invite links stay valid')])].join('\n'))
  }

  if (sub === 'remove' || sub === 'del') {
    const i = Number(args[1]) - 1
    if (!Number.isInteger(i) || !d.groups[i]) return reply(errMsg('Invalid number') + `\n${hint(`See ${prefix}joincheck list`)}`)
    const [g] = d.groups.splice(i, 1)
    save(); flush()
    return reply(okMsg('REMOVED') + `\n> ✦ ${g.name || linkOf(g)}`)
  }

  if (sub === 'list' || sub === 'status') {
    const head = ['⌘ *JOIN GATE* ⌘', '', `> ✦ *Gate:* ${d.enabled ? 'ON' : 'OFF'} • *Mode:* ${d.mode} • *Scope:* ${d.scope}`, `> ✦ *Required groups:* ${d.groups.length}`]
    if (!d.groups.length) return reply([...head, '', hint(`${prefix}joincheck add <link>`)].join('\n'))
    await resolveGroups(conn)
    const botSet = new Set([conn.user?.id, conn.user?.lid, conn.user?.pn].map(digits).filter(Boolean))
    const lines = []
    for (let i = 0; i < d.groups.length; i++) {
      const g = d.groups[i]
      const list = g.jid ? await readParticipants(conn, g.jid, { force: true }) : null
      const bot = list?.find((p) => participantMatches(p, botSet))
      const admin = bot?.admin === 'admin' || bot?.admin === 'superadmin'
      lines.push(`> ✦ *${i + 1}.* ${g.name || '(unresolved)'}\n>    ${list ? `${list.length} members • bot admin: ${admin ? 'yes' : 'no'}` : '❌ bot cannot read this group'}\n>    ${linkOf(g) || g.jid}`)
    }
    return reply([...head, '', ...lines].join('\n'))
  }

  if (sub === 'mode') {
    const v = String(args[1] || '').toLowerCase()
    if (!['strict', 'lenient'].includes(v)) return reply(errMsg('Use strict or lenient'))
    d.mode = v; save(); flush()
    return reply(okMsg(`Mode: ${v}`) + `\n${hint(v === 'strict' ? 'A group the bot cannot read counts as NOT joined' : 'Groups the bot cannot read are skipped')}`)
  }
  if (sub === 'scope') {
    const v = String(args[1] || '').toLowerCase()
    if (!['all', 'private'].includes(v)) return reply(errMsg('Use all or private'))
    d.scope = v; save(); flush()
    return reply(okMsg(`Scope: ${v}`))
  }
  if (sub === 'refresh') {
    let renewed = 0
    for (const g of d.groups) {
      try { if (g.jid) { const code = await conn.groupInviteCode(g.jid); if (code) { g.code = code; linkAt.set(g.jid, Date.now()); renewed++ } } } catch {}
    }
    save(); flush()
    return reply(okMsg('LINKS CHECKED') + `\n> ✦ Renewed ${renewed}/${d.groups.length}${renewed < d.groups.length ? `\n${hint('The bot must be admin in the others')}` : ''}`)
  }
  if (sub === 'stats') {
    return reply(['⌘ *JOIN GATE STATS* ⌘', '', `> ✦ *Gate:* ${d.enabled ? 'ON' : 'OFF'} (${d.mode}, ${d.scope})`, `> ✦ *Allowed commands:* ${d.stats.passed}`, `> ✦ *Blocked commands:* ${d.stats.blocked}`].join('\n'))
  }
  return reply(adminHelp(prefix))
}

// ───────────── plugin shape ─────────────
const handler = async (m, ctx = {}) => {
  const conn = ctx.conn
  const prefix = ctx.usedPrefix || config.prefix || '.'
  const cmd = String(ctx.command || '').toLowerCase()
  const args = Array.isArray(ctx.args) ? ctx.args.map(String) : []
  try {
    if ((cmd === CHECK || cmd === 'checkjoin') && (!args.length || !ctx.isOwner)) return await cmdCheck(conn, m, prefix)
    if (!ctx.isOwner) return conn.sendMessage(m.chat, { text: errMsg('Owner only') }, { quoted: m.raw })
    return await cmdAdmin(conn, m, args, prefix)
  } catch (err) {
    logger.warn(`[JoinGate] ${err?.message || err}`)
    return conn.sendMessage(m.chat, { text: errMsg('Join gate error') + `\n> ◈ ${String(err?.message || err).slice(0, 160)}` }, { quoted: m.raw })
  }
}

handler.before = async (conn, m) => {
  try {
    return await gate(conn, m)
  } catch (err) {
    // strict: an internal error must not open the door
    logger.warn(`[JoinGate] gate error: ${err?.message || err}`)
    return load().enabled && load().mode === 'strict' && load().groups.length > 0 && !m.fromMe && /^[.!#/](?!(joincheck|checkjoin|reqjoin|forcejoin)\b)\S/i.test(String(m.text || ''))
  }
}

handler.help = ['joincheck', 'joincheck on|off (owner)']
handler.tags = ['main']
handler.command = [CHECK, 'checkjoin', 'reqjoin', 'forcejoin']
handler.description = 'Strict force-join gate with live membership check'
handler.cooldown = 2000

export default handler
