import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import axios from 'axios'
import logger from '../lib/print.js'

// .tempmail  Disposable inboxes on mail.tm
// Mailboxes persist in database/tempmail.json. In groups, everything that contains mailbox data
// (address, password, message content) is sent to the user's private chat instead.

const API_URL = 'https://api.mail.tm'
const STORE_PATH = process.env.TEMPMAIL_STORE || path.join(process.cwd(), 'database', 'tempmail.json')
const TTL_MS = (Number(process.env.TEMPMAIL_TTL_HOURS) || 24) * 3600000
const MAX_TTL_MS = 72 * 3600000
const MAX_BOXES = Number(process.env.TEMPMAIL_MAX_BOXES) || 3
const CREATE_GAP_MS = 15000
const WATCH_POLL_MS = 25000
const WATCH_MAX_MS = 2 * 3600000
const WATCH_MAX_GLOBAL = 30
const WAIT_MS = 90000
const WAIT_POLL_MS = 4000
const PAGE_SIZE = 30
const VIEW_SIZE = 10
const MAX_ATTACH_BYTES = 10 * 1024 * 1024
const BODY_MAX = 1200
const NAME_RE = /^[a-z0-9][a-z0-9._-]{2,19}$/

if (!global.tempMailState) {
  global.tempMailState = {
    db: null,
    saveTimer: null,
    watchers: new Map(),
    waiting: new Set(),
    lastCreate: new Map(),
    tokens: new Map(),
    domains: { at: 0, list: [] },
    sweeper: null,
    exitHook: false
  }
}
const S = global.tempMailState

// === small helpers ===
const okMsg = (t) => '〘 ✓ 〙 ' + t
const badMsg = (t) => '〘 ✕ 〙 ' + t
const warnMsg = (t) => '〘 ⚠ 〙 ' + t
const busyMsg = (t) => '〘 ⏳ 〙 ' + t
const infoMsg = (t) => '〘 ◈ 〙 ' + t

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unref = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t }
const noop = () => {}

const clip = (s, n) => {
  const t = String(s || '')
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

const fmtLeft = (ms) => {
  const t = Math.max(0, Math.floor(ms / 60000))
  const h = Math.floor(t / 60)
  const mi = t % 60
  return h > 0 ? h + 'h ' + mi + 'm' : mi + 'm'
}

const fmtDate = (iso) => {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return 'unknown'
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

const fmtSize = (n) => {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
  return (v / 1024 / 1024).toFixed(1) + ' MB'
}

async function safeReact(m, emoji) {
  try { if (typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

const getArgs = (ctx) => {
  if (Array.isArray(ctx.args)) return ctx.args.map(String)
  const parts = String(ctx.text || '').trim().split(/\s+/).filter(Boolean)
  const first = (parts[0] || '').replace(/^[^a-zA-Z0-9]+/, '').toLowerCase()
  if (first === 'tempmail' || first === 'tmail') parts.shift()
  return parts
}

// Canonical-ish user key: phone digits, or lid:<digits> when only a LID is known.
const userKey = (m) => {
  const raw = String(m.sender || '')
  const num = raw.split('@')[0].split(':')[0]
  return raw.endsWith('@lid') ? 'lid:' + num : num
}

// === storage (debounced atomic writes) ===
function loadDb() {
  if (S.db) return S.db
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'))
    S.db = parsed && typeof parsed.users === 'object' && parsed.users ? parsed : { version: 1, users: {} }
  } catch (err) {
    S.db = { version: 1, users: {} }
  }
  return S.db
}

function flushSync() {
  if (!S.db) return
  try {
    fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true })
    const tmp = STORE_PATH + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(S.db))
    fs.renameSync(tmp, STORE_PATH)
  } catch (err) {
    logger.warn('[tempmail] save failed: ' + ((err && err.message) || err))
  }
}

function scheduleSave() {
  clearTimeout(S.saveTimer)
  S.saveTimer = unref(setTimeout(flushSync, 600))
}

function getUser(key, create) {
  const d = loadDb()
  let u = d.users[key]
  if (!u && create) {
    u = { activeId: '', boxes: [] }
    d.users[key] = u
  }
  return u || null
}

function findBoxById(key, id) {
  const u = getUser(key, false)
  if (!u) return null
  return u.boxes.find((b) => b.id === id) || null
}

// Removes expired mailboxes (locally and, best effort, on mail.tm) and stops their watchers.
function sweepExpired() {
  const d = loadDb()
  const now = Date.now()
  let changed = false
  for (const key of Object.keys(d.users)) {
    const u = d.users[key]
    const keep = []
    for (const box of u.boxes) {
      if (box.expiresAt > now) { keep.push(box); continue }
      changed = true
      dropRemote(box)
      const w = S.watchers.get(key)
      if (w && w.boxId === box.id) stopWatch(key)
    }
    u.boxes = keep
    if (!keep.length) delete d.users[key]
  }
  if (changed) scheduleSave()
}

function getActive(key) {
  sweepExpired()
  const u = getUser(key, false)
  if (!u || !u.boxes.length) return null
  return u.boxes.find((b) => b.id === u.activeId) || u.boxes[0]
}

// === mail.tm API ===
const http = axios.create({ baseURL: API_URL, timeout: 15000 })

const members = (data) => (Array.isArray(data) ? data : (data && data['hydra:member']) || [])

async function request(config, attempt) {
  const n = attempt || 0
  try {
    return await http.request(config)
  } catch (err) {
    const status = err && err.response ? err.response.status : 0
    const retryable = status === 429 || status >= 500 || (!status && err && err.isAxiosError)
    if (retryable && n < 2) {
      let wait = 900 * (n + 1)
      if (status === 429) {
        const ra = Number(err.response.headers && err.response.headers['retry-after'])
        if (ra > 0) wait = Math.min(5000, ra * 1000)
        else wait = 1500 * (n + 1)
      }
      await sleep(wait)
      return request(config, n + 1)
    }
    throw err
  }
}

async function tokenFor(box, force) {
  const hit = S.tokens.get(box.id)
  if (!force && hit && hit.exp > Date.now()) return hit.token
  const res = await request({ method: 'post', url: '/token', data: { address: box.email, password: box.password } })
  const token = res.data && res.data.token
  if (!token) throw new Error('The mail service returned no token.')
  S.tokens.set(box.id, { token: token, exp: Date.now() + 25 * 60000 })
  return token
}

async function authed(box, config) {
  const build = (token) => Object.assign({}, config, { headers: Object.assign({}, config.headers, { Authorization: 'Bearer ' + token }) })
  let token = await tokenFor(box, false)
  try {
    return await request(build(token))
  } catch (err) {
    if (err && err.response && err.response.status === 401) {
      token = await tokenFor(box, true)
      return request(build(token))
    }
    throw err
  }
}

function explain(err) {
  if (err && err.code === 'TAKEN') return err.message
  const status = err && err.response ? err.response.status : 0
  if (status === 401) return 'The mailbox login was rejected. It may have been deleted.'
  if (status === 404) return 'That item no longer exists.'
  if (status === 422) return 'The mail service rejected the request.'
  if (status === 429) return 'The mail service is rate limiting requests. Try again in a moment.'
  if (status >= 500) return 'The mail service is having problems. Try again later.'
  if (err && err.isAxiosError) return 'Could not reach the mail service.'
  return clip((err && err.message) || 'Unexpected error', 160)
}

async function getDomains() {
  if (S.domains.list.length && Date.now() - S.domains.at < 600000) return S.domains.list
  const res = await request({ method: 'get', url: '/domains' })
  const list = members(res.data).filter((d) => d && d.isActive && !d.isPrivate).map((d) => d.domain)
  if (list.length) S.domains = { at: Date.now(), list: list }
  return list
}

async function createMailbox(custom) {
  const domains = await getDomains()
  if (!domains.length) throw new Error('No mail domains are available right now.')
  let lastErr = null
  for (let i = 0; i < 3; i++) {
    const domain = domains[Math.floor(Math.random() * domains.length)]
    const name = custom || 'saziki' + crypto.randomBytes(3).toString('hex')
    const email = name + '@' + domain
    const password = crypto.randomBytes(9).toString('base64url')
    try {
      const res = await request({ method: 'post', url: '/accounts', data: { address: email, password: password } })
      return {
        id: String(res.data.id),
        email: email,
        password: password,
        createdAt: Date.now(),
        expiresAt: Date.now() + TTL_MS
      }
    } catch (err) {
      lastErr = err
      if (!(err && err.response && err.response.status === 422)) throw err
    }
  }
  if (custom) {
    const e = new Error('That name is already taken. Try another one.')
    e.code = 'TAKEN'
    throw e
  }
  throw lastErr
}

function dropRemote(box) {
  S.tokens.delete(box.id)
  authed(box, { method: 'delete', url: '/accounts/' + box.id }).catch(noop)
}

async function fetchInbox(box, page) {
  const res = await authed(box, { method: 'get', url: '/messages', params: { page: page || 1 } })
  const items = members(res.data)
  return { items: items, total: Number(res.data && res.data['hydra:totalItems']) || items.length }
}

async function fetchMessage(box, id) {
  const res = await authed(box, { method: 'get', url: '/messages/' + id })
  return res.data
}

function markSeen(box, id) {
  authed(box, { method: 'patch', url: '/messages/' + id, data: {}, headers: { 'Content-Type': 'application/merge-patch+json' } }).catch(noop)
}

async function resolveRef(box, ref) {
  if (/^[0-9a-f]{24}$/i.test(ref)) return ref
  const n = parseInt(ref, 10)
  if (!n || n < 1) return null
  const page = Math.floor((n - 1) / PAGE_SIZE) + 1
  const inbox = await fetchInbox(box, page)
  const item = inbox.items[(n - 1) % PAGE_SIZE]
  return item ? item.id : null
}

// === text extraction ===
function decodeEntities(s) {
  const map = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (all, ent) {
    const e = ent.toLowerCase()
    if (e.charAt(0) === '#') {
      const code = e.charAt(1) === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      if (code > 0 && code < 0x110000) {
        try { return String.fromCodePoint(code) } catch (err) { return '' }
      }
      return ''
    }
    return Object.prototype.hasOwnProperty.call(map, e) ? map[e] : all
  })
}

function htmlToText(html) {
  let s = String(html || '')
  s = s.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
  s = s.replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, function (all, href, label) {
    const text = label.replace(/<[^>]+>/g, '').trim()
    if (!text || text === href) return ' ' + href + ' '
    return text + ' (' + href + ')'
  })
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
  s = s.replace(/<[^>]+>/g, '')
  return decodeEntities(s)
}

function cleanBody(text) {
  let s = String(text || '').replace(/\r\n?/g, '\n')
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]/g, '')
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  s = s.replace(/`/g, "'")
  s = s.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
  s = s.replace(/\n{3,}/g, '\n\n')
  return s.trim()
}

function plainOf(detail) {
  let text = String(detail.text || '').trim()
  if (!text) {
    const html = Array.isArray(detail.html) ? detail.html.join('\n') : String(detail.html || '')
    text = htmlToText(html)
  }
  return cleanBody(text)
}

function shortenUrls(text) {
  return text.replace(/https?:\/\/[^\s]+/g, (u) => (u.length > 70 ? u.slice(0, 67) + '…' : u))
}

function extractCodes(subject, text) {
  const hay = String(subject || '') + '\n' + String(text || '')
  const found = []
  const add = (c) => {
    const v = String(c).replace(/[\s-]/g, '')
    if (v.length < 4 || v.length > 8) return
    if (/^(19|20)\d\d$/.test(v)) return
    if (found.indexOf(v) < 0) found.push(v)
  }
  let mt
  const kw = /(?:code|otp|pin|passcode|token|verification|verify|confirm)[^\n]{0,30}?\b(\d{3}[ -]?\d{3}|\d{4,8})\b/gi
  while ((mt = kw.exec(hay)) !== null) add(mt[1])
  const kw2 = /(?:[Cc]ode|CODE|OTP|otp)\s*(?:is|:|=)?\s*([A-Z0-9]{5,8})\b/g
  while ((mt = kw2.exec(hay)) !== null) {
    if (/\d/.test(mt[1]) && /[A-Z]/.test(mt[1])) add(mt[1])
  }
  if (!found.length) {
    const six = /\b(\d{6})\b/g
    while ((mt = six.exec(hay)) !== null) add(mt[1])
  }
  return found.slice(0, 3)
}

function extractLinks(detail, plain) {
  const urls = []
  const push = (u) => {
    const v = String(u || '').replace(/&amp;/g, '&').replace(/[.,;]+$/, '')
    if (!/^https?:\/\//i.test(v) || v.length > 300) return
    if (urls.indexOf(v) < 0) urls.push(v)
  }
  const html = Array.isArray(detail.html) ? detail.html.join('\n') : String(detail.html || '')
  const href = /href=["']([^"']+)["']/gi
  let mt
  while ((mt = href.exec(html)) !== null) push(mt[1])
  const raw = /https?:\/\/[^\s<>"')\]]+/g
  while ((mt = raw.exec(plain)) !== null) push(mt[0])
  const good = /verif|confirm|activat|reset|token|magic|login|signin|auth|validate|otp/i
  const bad = /unsubscribe|optout|opt-out|preferences|\.(png|jpe?g|gif|svg|webp)(\?|$)/i
  const keyed = urls.filter((u) => good.test(u) && !bad.test(u))
  return keyed.slice(0, 3)
}

const fromOf = (item) => {
  const f = item && item.from
  if (!f) return 'unknown'
  const addr = f.address || 'unknown'
  return clip(f.name && f.name !== addr ? f.name + ' <' + addr + '>' : addr, 80)
}

// === rendering ===
function boxLines(box, slot, total) {
  return [
    '> ✦ *Email:* ' + box.email,
    '> ✦ *Password:* ' + box.password,
    '> ◈ *Expires in:* ' + fmtLeft(box.expiresAt - Date.now()),
    '> ◈ *Slot:* ' + slot + ' of ' + total
  ]
}

function inboxText(box, items, total, page, start, prefix) {
  const L = []
  L.push('⌘ *𝗧𝗘𝗠𝗣 𝗠𝗔𝗜𝗟* ⌘')
  L.push('')
  L.push('〘 ◈ 〙 *Inbox*')
  L.push('')
  L.push('✦ *𝗠𝗔𝗜𝗟𝗕𝗢𝗫*')
  L.push('> ✦ *Address:* ' + box.email)
  L.push('> ◈ *Messages:* ' + total)
  L.push('> ◈ *Expires in:* ' + fmtLeft(box.expiresAt - Date.now()))
  L.push('')
  L.push('✦ *𝗠𝗘𝗦𝗦𝗔𝗚𝗘𝗦*')
  if (!items.length) {
    L.push('> ◈ _' + (total ? 'No messages on this page' : 'The inbox is empty') + '_')
  }
  items.forEach((it, i) => {
    const mark = it.seen ? '◈' : '✦'
    L.push('> ' + mark + ' *' + (start + i + 1) + '.* ' + clip(it.subject || '(no subject)', 60))
    L.push('>    ' + fromOf(it) + ' - ' + fmtDate(it.createdAt).slice(11, 16))
  })
  L.push('')
  L.push('▷ _✦ unread, ◈ read. Use ' + prefix + 'tempmail read <n>_')
  return L.join('\n')
}

function messageCard(detail, prefix) {
  const plain = plainOf(detail)
  const codes = extractCodes(detail.subject, plain)
  const links = extractLinks(detail, plain)
  const atts = Array.isArray(detail.attachments) ? detail.attachments : []
  const L = []
  L.push('⌘ *𝗠𝗔𝗜𝗟* ⌘')
  L.push('')
  L.push('〘 ◈ 〙 *Message*')
  L.push('')
  L.push('✦ *𝗗𝗘𝗧𝗔𝗜𝗟𝗦*')
  L.push('> ✦ *From:* ' + fromOf(detail))
  L.push('> ✦ *Subject:* ' + clip(detail.subject || '(no subject)', 100))
  L.push('> ◈ *Date:* ' + fmtDate(detail.createdAt))
  if (atts.length) L.push('> ◈ *Files:* ' + atts.length)
  if (codes.length) {
    L.push('')
    L.push('✦ *𝗖𝗢𝗗𝗘*')
    codes.forEach((c) => L.push('> ✦ *Code:* ' + c))
  }
  if (links.length) {
    L.push('')
    L.push('✦ *𝗟𝗜𝗡𝗞𝗦*')
    links.forEach((u) => L.push('> ◈ ' + u))
  }
  L.push('')
  L.push('✦ *𝗠𝗘𝗦𝗦𝗔𝗚𝗘*')
  const body = clip(shortenUrls(plain) || 'No content', BODY_MAX)
  body.split('\n').forEach((line) => L.push('> ' + (line || ' ')))
  L.push('')
  L.push('▷ _Never open links or files from senders you do not trust_')
  return L.join('\n')
}

function helpText(p) {
  return [
    '⌘ *𝗧𝗘𝗠𝗣 𝗠𝗔𝗜𝗟* ⌘',
    '',
    '✦ *𝗠𝗔𝗜𝗟𝗕𝗢𝗫*',
    '> ✦ *Create:* ' + p + 'tempmail  or  ' + p + 'tempmail new <name>',
    '> ◈ *Mine:* ' + p + 'tempmail list | use <n> | delete [n|all] | extend',
    '',
    '✦ *𝗜𝗡𝗕𝗢𝗫*',
    '> ✦ *Inbox:* ' + p + 'tempmail check [page]',
    '> ✦ *Read:* ' + p + 'tempmail read <n>',
    '> ◈ *Code:* ' + p + 'tempmail code  (latest verification code)',
    '> ◈ *Wait:* ' + p + 'tempmail wait  (waits up to 90 s for a new mail)',
    '> ◈ *Alerts:* ' + p + 'tempmail watch on | off',
    '> ◈ *Files:* ' + p + 'tempmail attach <n>',
    '> ◈ *Remove:* ' + p + 'tempmail trash <n>',
    '> ◈ *Domains:* ' + p + 'tempmail domains',
    '',
    '▷ _In groups, mailbox details are sent to your private chat_'
  ].join('\n')
}

// === delivery (private in groups) ===
const qr = (prefix, label, cmd) => ({ text: label, id: prefix + 'tempmail ' + cmd })

function makeIo(m, conn) {
  const isGroup = String(m.chat || '').endsWith('@g.us')
  const target = isGroup ? m.sender : m.chat
  let noticed = false

  const notice = async () => {
    if (!isGroup || noticed) return
    noticed = true
    await m.reply(infoMsg('*Sent to your private chat*\n▷ _Mailbox details are never posted in groups_')).catch(noop)
  }

  const text = async (t) => {
    if (!isGroup) return m.reply(t)
    try {
      await conn.sendMessage(target, { text: t })
      await notice()
      return true
    } catch (err) {
      await m.reply(warnMsg('*Could not message you privately*\n▷ _Open a private chat with the bot and use the command there_')).catch(noop)
      return false
    }
  }

  const panel = async (payload, fallback) => {
    try {
      await conn.sendButton(target, payload, isGroup ? undefined : m.raw)
      await notice()
      return true
    } catch (err) {
      return text(fallback)
    }
  }

  return { isGroup: isGroup, target: target, text: text, panel: panel }
}

async function showMessage(c, box, detail) {
  const card = messageCard(detail, c.prefix)
  const atts = Array.isArray(detail.attachments) ? detail.attachments : []
  const nodes = [qr(c.prefix, '📥 Inbox', 'check'), qr(c.prefix, '🗑 Delete', 'trash ' + detail.id)]
  if (atts.length) nodes.push(qr(c.prefix, '📎 Files', 'attach ' + detail.id))
  const hint = '\n\n▷ _' + c.prefix + 'tempmail trash ' + detail.id + '_'
  await c.io.panel({ text: card, footer: 'Saziki Temp Mail', nativeFlow: nodes }, card + hint)
}

// === watchers (new mail alerts) ===
function stopWatch(key) {
  const w = S.watchers.get(key)
  if (!w) return false
  clearInterval(w.timer)
  S.watchers.delete(key)
  return true
}

async function startWatch(conn, key, chat, prefix, box) {
  stopWatch(key)
  if (S.watchers.size >= WATCH_MAX_GLOBAL) throw new Error('Too many alert watchers are active. Try again later.')
  const base = await fetchInbox(box, 1)
  const w = {
    key: key,
    chat: chat,
    conn: conn,
    prefix: prefix,
    boxId: box.id,
    seen: new Set(base.items.map((i) => i.id)),
    startedAt: Date.now(),
    busy: false,
    errors: 0,
    timer: null
  }
  w.timer = unref(setInterval(() => { watchTick(w) }, WATCH_POLL_MS))
  S.watchers.set(key, w)
  return w
}

async function watchTick(w) {
  if (w.busy) return
  w.busy = true
  const say = (t) => w.conn.sendMessage(w.chat, { text: t }).catch(noop)
  try {
    const box = findBoxById(w.key, w.boxId)
    if (!box || box.expiresAt <= Date.now() || Date.now() - w.startedAt > WATCH_MAX_MS) {
      stopWatch(w.key)
      await say(infoMsg('*Mail alerts stopped*\n▷ _The watch period or the mailbox has ended_'))
      return
    }
    const inbox = await fetchInbox(box, 1)
    const fresh = inbox.items.filter((i) => !w.seen.has(i.id)).reverse().slice(0, 3)
    inbox.items.forEach((i) => w.seen.add(i.id))
    for (const it of fresh) {
      let codes = []
      try {
        const detail = await fetchMessage(box, it.id)
        codes = extractCodes(detail.subject, plainOf(detail))
      } catch (err) {}
      const L = []
      L.push('⌘ *𝗡𝗘𝗪 𝗠𝗔𝗜𝗟* ⌘')
      L.push('')
      L.push('〘 ◈ 〙 *Message received*')
      L.push('')
      L.push('✦ *𝗠𝗔𝗜𝗟*')
      L.push('> ✦ *Box:* ' + box.email)
      L.push('> ✦ *From:* ' + fromOf(it))
      L.push('> ✦ *Subject:* ' + clip(it.subject || '(no subject)', 80))
      codes.forEach((cd) => L.push('> ✦ *Code:* ' + cd))
      L.push('')
      L.push('▷ _' + w.prefix + 'tempmail read ' + it.id + '_')
      await say(L.join('\n'))
    }
    w.errors = 0
  } catch (err) {
    w.errors++
    if (w.errors >= 5) {
      stopWatch(w.key)
      await say(warnMsg('*Mail alerts stopped*\n> ◈ *Reason:* ' + explain(err)))
    }
  } finally {
    w.busy = false
  }
}

// === commands ===
async function cmdNew(c) {
  const name = String(c.rest[0] || '').toLowerCase()
  if (name && !NAME_RE.test(name)) {
    return c.m.reply(warnMsg('*Invalid name*\n> ◈ *Rules:* 3-20 chars, a-z 0-9 . _ -, starts with a letter or digit'))
  }
  const u = getUser(c.key, true)
  sweepExpired()
  const mine = getUser(c.key, true)
  if (mine.boxes.length >= MAX_BOXES) {
    return c.m.reply(warnMsg('*Mailbox limit reached* (' + MAX_BOXES + ')\n▷ _Remove one with ' + c.prefix + 'tempmail delete <n>_'))
  }
  const last = S.lastCreate.get(c.key) || 0
  if (Date.now() - last < CREATE_GAP_MS) {
    return c.m.reply(warnMsg('*Slow down*\n▷ _Wait a few seconds before creating another mailbox_'))
  }
  S.lastCreate.set(c.key, Date.now())

  await safeReact(c.m, '📧')
  const box = await createMailbox(name)
  mine.boxes.push(box)
  mine.activeId = box.id
  scheduleSave()

  const L = []
  L.push('⌘ *𝗧𝗘𝗠𝗣 𝗠𝗔𝗜𝗟* ⌘')
  L.push('')
  L.push('〘 ✓ 〙 *Mailbox created*')
  L.push('')
  L.push('✦ *𝗠𝗔𝗜𝗟𝗕𝗢𝗫*')
  boxLines(box, mine.boxes.length, MAX_BOXES).forEach((l) => L.push(l))
  L.push('')
  L.push('▷ _Use the buttons below or send ' + c.prefix + 'tempmail check_')
  const text = L.join('\n')

  const p = c.prefix
  const nodes = [
    qr(p, '📥 Inbox', 'check'),
    qr(p, '⏱ Wait for mail', 'wait'),
    qr(p, '🔔 Alerts on', 'watch on'),
    {
      text: '⚙ More',
      sections: [{
        title: 'Mailbox tools',
        rows: [
          { title: '🔑 Latest code', description: 'Show the newest verification code', id: p + 'tempmail code' },
          { title: '📚 My mailboxes', description: 'List all your mailboxes', id: p + 'tempmail list' },
          { title: '➕ Another mailbox', description: 'Create a new random mailbox', id: p + 'tempmail new' },
          { title: '⏳ Extend', description: 'Add 24 hours to this mailbox', id: p + 'tempmail extend' },
          { title: '🌐 Domains', description: 'Show available domains', id: p + 'tempmail domains' }
        ]
      }]
    }
  ]
  await c.io.panel({ text: text, footer: 'Saziki Temp Mail', nativeFlow: nodes }, text + '\n\n' + helpText(p))
  await safeReact(c.m, '✅')
}

async function cmdCheck(c, box) {
  const page = Math.max(1, parseInt(c.rest[0], 10) || 1)
  const start = (page - 1) * VIEW_SIZE
  const apiPage = Math.floor(start / PAGE_SIZE) + 1
  const inbox = await fetchInbox(box, apiPage)
  const off = start % PAGE_SIZE
  const items = inbox.items.slice(off, off + VIEW_SIZE)
  const text = inboxText(box, items, inbox.total, page, start, c.prefix)

  const p = c.prefix
  const nodes = [qr(p, '🔄 Refresh', 'check' + (page > 1 ? ' ' + page : '')), qr(p, '🔑 Latest code', 'code')]
  if (inbox.total > start + VIEW_SIZE) nodes.push(qr(p, '➡ Next page', 'check ' + (page + 1)))
  if (items.length) {
    nodes.push({
      text: '📖 Open message',
      sections: [{
        title: 'Messages',
        rows: items.map((it, i) => ({
          title: clip((start + i + 1) + '. ' + (it.subject || '(no subject)'), 24),
          description: clip(fromOf(it) + ' - ' + (it.intro || ''), 72),
          id: p + 'tempmail read ' + it.id
        }))
      }]
    })
  }
  await c.io.panel({ text: text, footer: 'Saziki Temp Mail', nativeFlow: nodes }, text)
}

async function cmdRead(c, box) {
  const ref = c.rest[0]
  if (!ref) return c.m.reply(warnMsg('*Usage:* ' + c.prefix + 'tempmail read <number>'))
  const id = await resolveRef(box, ref)
  if (!id) return c.m.reply(warnMsg('*No such message*\n▷ _Check the number with ' + c.prefix + 'tempmail check_'))
  const detail = await fetchMessage(box, id)
  markSeen(box, id)
  await showMessage(c, box, detail)
}

async function cmdCode(c, box) {
  const inbox = await fetchInbox(box, 1)
  if (!inbox.items.length) {
    return c.io.text(warnMsg('*The inbox is empty*\n▷ _Use ' + c.prefix + 'tempmail wait to wait for a message_'))
  }
  for (const it of inbox.items.slice(0, 5)) {
    const detail = await fetchMessage(box, it.id)
    const codes = extractCodes(detail.subject, plainOf(detail))
    if (!codes.length) continue
    markSeen(box, it.id)
    const L = []
    L.push('⌘ *𝗩𝗘𝗥𝗜𝗙𝗜𝗖𝗔𝗧𝗜𝗢𝗡 𝗖𝗢𝗗𝗘* ⌘')
    L.push('')
    L.push('〘 ✓ 〙 *Code found*')
    L.push('')
    L.push('✦ *𝗖𝗢𝗗𝗘*')
    codes.forEach((cd) => L.push('> ✦ *Code:* ' + cd))
    L.push('> ◈ *From:* ' + fromOf(detail))
    L.push('> ◈ *Subject:* ' + clip(detail.subject || '(no subject)', 80))
    L.push('')
    L.push('▷ _' + c.prefix + 'tempmail read ' + it.id + ' shows the full message_')
    return c.io.text(L.join('\n'))
  }
  return c.io.text(warnMsg('*No verification code found* in the latest messages\n▷ _Use ' + c.prefix + 'tempmail wait to wait for a new one_'))
}

async function cmdWait(c, box) {
  if (S.waiting.has(c.key)) return c.m.reply(warnMsg('*Already waiting*\n▷ _A wait is already running for you_'))
  S.waiting.add(c.key)
  try {
    const base = await fetchInbox(box, 1)
    const known = new Set(base.items.map((i) => i.id))
    const ok = await c.io.text(busyMsg('*Waiting for a new message...*\n> ◈ *Address:* ' + box.email + '\n▷ _Up to ' + Math.round(WAIT_MS / 1000) + ' seconds_'))
    if (ok === false) return
    const end = Date.now() + WAIT_MS
    let errors = 0
    while (Date.now() < end) {
      await sleep(WAIT_POLL_MS)
      let inbox
      try {
        inbox = await fetchInbox(box, 1)
        errors = 0
      } catch (err) {
        errors++
        if (errors >= 3) throw err
        continue
      }
      const fresh = inbox.items.find((i) => !known.has(i.id))
      if (fresh) {
        const detail = await fetchMessage(box, fresh.id)
        markSeen(box, fresh.id)
        await showMessage(c, box, detail)
        return
      }
    }
    await c.io.text(warnMsg('*No new message arrived*\n▷ _Try again after you trigger the email_'))
  } finally {
    S.waiting.delete(c.key)
  }
}

async function cmdList(c) {
  sweepExpired()
  const u = getUser(c.key, false)
  const active = getActive(c.key)
  if (!u || !u.boxes.length) {
    return c.m.reply(warnMsg('*No mailboxes yet*\n▷ _Create one with ' + c.prefix + 'tempmail_'))
  }
  const w = S.watchers.get(c.key)
  const L = []
  L.push('⌘ *𝗠𝗬 𝗠𝗔𝗜𝗟𝗕𝗢𝗫𝗘𝗦* ⌘')
  L.push('')
  L.push('✦ *𝗟𝗜𝗦𝗧*')
  u.boxes.forEach((b, i) => {
    const mark = active && active.id === b.id ? '✦' : '◈'
    const alert = w && w.boxId === b.id ? ' (alerts on)' : ''
    L.push('> ' + mark + ' *' + (i + 1) + '.* ' + b.email + ' - ' + fmtLeft(b.expiresAt - Date.now()) + alert)
  })
  L.push('')
  L.push('▷ _✦ is the active mailbox. Switch with ' + c.prefix + 'tempmail use <n>_')
  await c.io.text(L.join('\n'))
}

async function cmdUse(c) {
  const u = getUser(c.key, false)
  const n = parseInt(c.rest[0], 10)
  if (!u || !n || n < 1 || n > u.boxes.length) {
    return c.m.reply(warnMsg('*Usage:* ' + c.prefix + 'tempmail use <number>\n▷ _See numbers with ' + c.prefix + 'tempmail list_'))
  }
  u.activeId = u.boxes[n - 1].id
  scheduleSave()
  return c.io.text(okMsg('*Active mailbox:* ' + u.boxes[n - 1].email))
}

async function cmdDelete(c) {
  const u = getUser(c.key, false)
  if (!u || !u.boxes.length) return c.m.reply(warnMsg('*No mailboxes to delete*'))
  const arg = String(c.rest[0] || '').toLowerCase()
  let targets = []
  if (arg === 'all') {
    targets = u.boxes.slice()
  } else if (!arg) {
    const a = getActive(c.key)
    if (a) targets = [a]
  } else {
    const n = parseInt(arg, 10)
    if (!n || n < 1 || n > u.boxes.length) return c.m.reply(warnMsg('*Usage:* ' + c.prefix + 'tempmail delete <number | all>'))
    targets = [u.boxes[n - 1]]
  }
  if (!targets.length) return c.m.reply(warnMsg('*Nothing to delete*'))
  for (const box of targets) {
    dropRemote(box)
    const w = S.watchers.get(c.key)
    if (w && w.boxId === box.id) stopWatch(c.key)
  }
  const ids = targets.map((b) => b.id)
  u.boxes = u.boxes.filter((b) => ids.indexOf(b.id) < 0)
  if (!u.boxes.length) delete loadDb().users[c.key]
  scheduleSave()
  return c.io.text(okMsg('*Deleted ' + targets.length + ' mailbox' + (targets.length > 1 ? 'es' : '') + '*\n▷ _The address no longer receives mail_'))
}

async function cmdExtend(c, box) {
  const now = Date.now()
  box.expiresAt = Math.min(box.expiresAt + TTL_MS, now + MAX_TTL_MS)
  scheduleSave()
  return c.io.text(okMsg('*Mailbox extended*\n> ◈ *Expires in:* ' + fmtLeft(box.expiresAt - now) + '\n▷ _The maximum is ' + Math.round(MAX_TTL_MS / 3600000) + ' hours from now_'))
}

async function cmdTrash(c, box) {
  const ref = c.rest[0]
  if (!ref) return c.m.reply(warnMsg('*Usage:* ' + c.prefix + 'tempmail trash <number>'))
  const id = await resolveRef(box, ref)
  if (!id) return c.m.reply(warnMsg('*No such message*'))
  await authed(box, { method: 'delete', url: '/messages/' + id })
  return c.io.text(okMsg('*Message deleted*'))
}

async function cmdAttach(c, box) {
  const ref = c.rest[0]
  if (!ref) return c.m.reply(warnMsg('*Usage:* ' + c.prefix + 'tempmail attach <number>'))
  const id = await resolveRef(box, ref)
  if (!id) return c.m.reply(warnMsg('*No such message*'))
  const detail = await fetchMessage(box, id)
  const atts = Array.isArray(detail.attachments) ? detail.attachments : []
  if (!atts.length) return c.io.text(warnMsg('*This message has no attachments*'))
  let sent = 0
  let skipped = 0
  for (const att of atts.slice(0, 3)) {
    if (Number(att.size) > MAX_ATTACH_BYTES) { skipped++; continue }
    const res = await authed(box, { method: 'get', url: att.downloadUrl, responseType: 'arraybuffer', maxContentLength: MAX_ATTACH_BYTES })
    await c.conn.sendMessage(c.io.target, {
      document: Buffer.from(res.data),
      fileName: clip(att.filename || 'attachment', 80),
      mimetype: att.contentType || 'application/octet-stream'
    })
    sent++
  }
  let line = okMsg('*Sent ' + sent + ' file' + (sent === 1 ? '' : 's') + '*')
  if (skipped) line += '\n> ◈ *Skipped:* ' + skipped + ' over ' + fmtSize(MAX_ATTACH_BYTES)
  line += '\n▷ _Scan unknown files before opening them_'
  return c.io.text(line)
}

async function cmdWatch(c, box) {
  const arg = String(c.rest[0] || '').toLowerCase()
  const w = S.watchers.get(c.key)
  if (arg === 'off' || arg === 'stop') {
    return c.io.text(stopWatch(c.key) ? okMsg('*Mail alerts off*') : warnMsg('*Alerts were not running*'))
  }
  if (arg === 'on' || arg === 'start') {
    await startWatch(c.conn, c.key, c.io.target, c.prefix, box)
    return c.io.text(okMsg('*Mail alerts on*\n> ◈ *Box:* ' + box.email + '\n> ◈ *Duration:* ' + Math.round(WATCH_MAX_MS / 3600000) + ' hours\n▷ _New mail is sent here automatically_'))
  }
  return c.io.text(infoMsg('*Mail alerts:* ' + (w ? 'On' : 'Off') + '\n▷ _' + c.prefix + 'tempmail watch on | off_'))
}

async function cmdDomains(c) {
  const list = await getDomains()
  if (!list.length) return c.m.reply(warnMsg('*No domains are available right now*'))
  const L = ['⌘ *𝗗𝗢𝗠𝗔𝗜𝗡𝗦* ⌘', '', '✦ *𝗔𝗩𝗔𝗜𝗟𝗔𝗕𝗟𝗘*']
  list.forEach((d) => L.push('> ◈ ' + d))
  L.push('')
  L.push('▷ _A domain is picked at random for every new mailbox_')
  return c.m.reply(L.join('\n'))
}

const SUB = {
  new: 'new', create: 'new', gen: 'new',
  check: 'check', inbox: 'check', refresh: 'check', mail: 'check',
  read: 'read', open: 'read', view: 'read',
  code: 'code', otp: 'code',
  wait: 'wait',
  list: 'list', boxes: 'list',
  use: 'use', switch: 'use',
  delete: 'delete', del: 'delete', remove: 'delete',
  trash: 'trash', rmmsg: 'trash',
  attach: 'attach', attachments: 'attach', files: 'attach',
  watch: 'watch', alerts: 'watch',
  extend: 'extend', renew: 'extend',
  domains: 'domains',
  help: 'help', h: 'help'
}
const NEEDS_BOX = ['check', 'read', 'code', 'wait', 'trash', 'attach', 'watch', 'extend']

let handler = async (m, ctx) => {
  const conn = ctx.conn
  const prefix = ctx.usedPrefix || '.'
  const args = getArgs(ctx)
  const first = String(args[0] || '').toLowerCase()
  const action = first ? SUB[first] : 'new'
  const c = { m: m, conn: conn, prefix: prefix, key: userKey(m), rest: args.slice(1), io: makeIo(m, conn) }

  try {
    if (!action || action === 'help') return await m.reply(helpText(prefix))

    let box = null
    if (NEEDS_BOX.indexOf(action) >= 0) {
      box = getActive(c.key)
      if (!box) return await m.reply(warnMsg('*No active mailbox*\n▷ _Create one with ' + prefix + 'tempmail_'))
    }

    switch (action) {
      case 'new': return await cmdNew(c)
      case 'check': return await cmdCheck(c, box)
      case 'read': return await cmdRead(c, box)
      case 'code': return await cmdCode(c, box)
      case 'wait': return await cmdWait(c, box)
      case 'list': return await cmdList(c)
      case 'use': return await cmdUse(c)
      case 'delete': return await cmdDelete(c)
      case 'extend': return await cmdExtend(c, box)
      case 'trash': return await cmdTrash(c, box)
      case 'attach': return await cmdAttach(c, box)
      case 'watch': return await cmdWatch(c, box)
      case 'domains': return await cmdDomains(c)
      default: return await m.reply(helpText(prefix))
    }
  } catch (err) {
    logger.warn('[tempmail] ' + ((err && err.message) || err))
    await safeReact(m, '❌')
    return m.reply(badMsg('*Temp mail error*\n> ◈ *Reason:* ' + explain(err))).catch(noop)
  }
}

// === background cleanup ===
if (S.sweeper) clearInterval(S.sweeper)
S.sweeper = unref(setInterval(() => {
  try { sweepExpired() } catch (err) {}
}, 10 * 60000))

if (!S.exitHook) {
  S.exitHook = true
  process.on('exit', () => {
    try { flushSync() } catch (err) {}
  })
}

handler.help = ['tempmail', 'tempmail new <name>', 'tempmail check', 'tempmail read <n>', 'tempmail code', 'tempmail wait', 'tempmail watch on|off']
handler.tags = ['tools']
handler.command = ['tempmail', 'tmail']
handler.cooldown = 2000

export default handler