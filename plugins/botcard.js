import fs from 'node:fs'
import path from 'node:path'

const SESSIONS_ROOT = path.resolve(process.cwd(), 'sub-sessions')
const STATS_FILE = path.resolve(process.cwd(), 'database', 'botcard-stats.json')

const state = (global.botCardState ||= {
  stats: loadStats()
})

// ───────────────────────── Canvas Loader ─────────────────────────
async function loadCanvasModule() {
  for (const modName of ['canvas', '@napi-rs/canvas']) {
    try {
      const mod = await import(modName)
      if (typeof mod.createCanvas === 'function') return mod
      if (typeof mod.default?.createCanvas === 'function') return mod.default
    } catch {}
  }
  throw new Error('مكتبة canvas غير مثبتة. ثبّت canvas أو @napi-rs/canvas لتوليد البطاقة.')
}

// ───────────────────────── Stats Storage ─────────────────────────
function loadStats() {
  try {
    if (fs.existsSync(STATS_FILE)) {
      return JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) || {}
    }
  } catch {}
  return {}
}

function saveStats() {
  try {
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true })
    fs.writeFileSync(STATS_FILE, JSON.stringify(state.stats, null, 2))
  } catch {}
}

function normalizeId(raw = '') {
  return String(raw || '').replace(/:.*@/, '@').trim()
}

function extractPhone(raw = '') {
  const clean = normalizeId(raw).split('@')[0].replace(/\D/g, '')
  return clean || null
}

function getOrCreateUserStat(key, extra = {}) {
  if (!key) return { commands: 0, since: new Date().toLocaleDateString('en-GB') }
  if (!state.stats[key]) {
    state.stats[key] = {
      commands: 0,
      since: new Date().toLocaleDateString('en-GB'),
      ...extra
    }
    saveStats()
  }
  return state.stats[key]
}

// ───────────────────────── Identity & Sub-bot Resolution ─────────────────────────
function resolveTargetIdentity(m, args = []) {
  const mentioned = m?.mentionedJid?.[0]
  const quotedSender = m?.quoted?.sender
  const argPhone = extractPhone(args.join(' '))

  let rawTarget = mentioned || quotedSender || (argPhone ? `${argPhone}@s.whatsapp.net` : null) || m?.sender || m?.chat || ''
  rawTarget = normalizeId(rawTarget)

  const isLid = rawTarget.endsWith('@lid') || (rawTarget === normalizeId(m?.sender) && String(m?.senderPn || '').endsWith('@lid'))
  const pnDigits =
    (rawTarget === normalizeId(m?.sender) && extractPhone(m?.senderPn)) ||
    (rawTarget.endsWith('@s.whatsapp.net') && extractPhone(rawTarget)) ||
    argPhone ||
    null

  const subSessionPath = pnDigits ? path.join(SESSIONS_ROOT, pnDigits) : null
  const hasSubSession = Boolean(subSessionPath && fs.existsSync(subSessionPath))

  let linkedDate = null
  if (hasSubSession) {
    try {
      const credsFile = path.join(subSessionPath, 'creds.json')
      const targetFile = fs.existsSync(credsFile) ? credsFile : subSessionPath
      const stat = fs.statSync(targetFile)
      linkedDate = new Date(stat.birthtimeMs || stat.mtimeMs).toLocaleDateString('en-GB')
    } catch {}
  }

  const statKey = pnDigits || rawTarget
  const userStat = getOrCreateUserStat(statKey, linkedDate ? { since: linkedDate } : {})
  if (linkedDate && !userStat.linkedAt) {
    userStat.linkedAt = linkedDate
    saveStats()
  }

  const displayName =
    (rawTarget === normalizeId(m?.sender) && m?.pushName) ||
    m?.quoted?.pushName ||
    (pnDigits ? `+${pnDigits}` : rawTarget.split('@')[0] || 'User')

  const statusText = hasSubSession
    ? 'Sub-bot Active'
    : m?.isGroup
      ? 'Group Member'
      : 'Direct User'

  return {
    displayName,
    rawId: rawTarget || 'unknown',
    isLid,
    pnDigits,
    idLabel: pnDigits ? `+${pnDigits}` : rawTarget,
    secondaryId: isLid ? rawTarget : pnDigits ? `${pnDigits}@s.whatsapp.net` : rawTarget,
    hasSubSession,
    statusText,
    commandsCount: Number(userStat.commands || 0),
    dateLabel: userStat.linkedAt || userStat.since || new Date().toLocaleDateString('en-GB')
  }
}

// ───────────────────────── Card Renderer ─────────────────────────
function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

async function renderBotCard(info, botName = 'Saziki Bot') {
  const { createCanvas, loadImage } = await loadCanvasModule()
  const width = 920
  const height = 460
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, width, height)
  bg.addColorStop(0, '#090d16')
  bg.addColorStop(0.55, '#111b2e')
  bg.addColorStop(1, '#0b1322')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, width, height)

  // Decorative accent glow
  ctx.save()
  ctx.fillStyle = 'rgba(16, 185, 129, 0.12)'
  ctx.beginPath()
  ctx.arc(width - 90, 80, 170, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(56, 189, 248, 0.10)'
  ctx.beginPath()
  ctx.arc(120, height - 60, 150, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()

  // Main card container
  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 24)
  ctx.fillStyle = 'rgba(17, 24, 39, 0.88)'
  ctx.fill()
  ctx.lineWidth = 2
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)'
  ctx.stroke()

  // Top tag
  drawRoundedRect(ctx, 56, 52, 230, 34, 17)
  ctx.fillStyle = info.hasSubSession ? 'rgba(16, 185, 129, 0.18)' : 'rgba(56, 189, 248, 0.18)'
  ctx.fill()
  ctx.fillStyle = info.hasSubSession ? '#34d399' : '#38bdf8'
  ctx.font = 'bold 16px sans-serif'
  ctx.fillText(info.hasSubSession ? `${botName} • SUB-BOT` : `${botName} • IDENTITY`, 74, 75)

  // Avatar circle
  const avatarX = 136
  const avatarY = 205
  const avatarR = 72
  ctx.save()
  ctx.beginPath()
  ctx.arc(avatarX, avatarY, avatarR, 0, Math.PI * 2)
  ctx.closePath()
  ctx.clip()

  let avatarDrawn = false
  if (typeof loadImage === 'function' && info.avatarUrl) {
    try {
      const img = await loadImage(info.avatarUrl)
      ctx.drawImage(img, avatarX - avatarR, avatarY - avatarR, avatarR * 2, avatarR * 2)
      avatarDrawn = true
    } catch {}
  }

  if (!avatarDrawn) {
    const avGrad = ctx.createLinearGradient(avatarX - avatarR, avatarY - avatarR, avatarX + avatarR, avatarY + avatarR)
    avGrad.addColorStop(0, '#10b981')
    avGrad.addColorStop(1, '#0284c7')
    ctx.fillStyle = avGrad
    ctx.fillRect(avatarX - avatarR, avatarY - avatarR, avatarR * 2, avatarR * 2)
    ctx.fillStyle = '#ffffff'
    ctx.font = 'bold 46px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const initial = String(info.displayName || 'U').trim().charAt(0).toUpperCase() || 'U'
    ctx.fillText(initial, avatarX, avatarY + 2)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
  }
  ctx.restore()

  // Avatar ring
  ctx.beginPath()
  ctx.arc(avatarX, avatarY, avatarR + 3, 0, Math.PI * 2)
  ctx.lineWidth = 3
  ctx.strokeStyle = info.hasSubSession ? '#10b981' : '#38bdf8'
  ctx.stroke()

  // Name & identifiers
  const textX = 242
  ctx.fillStyle = '#f8fafc'
  ctx.font = 'bold 34px sans-serif'
  ctx.fillText(String(info.displayName || 'User').slice(0, 26), textX, 152)

  ctx.fillStyle = '#94a3b8'
  ctx.font = '20px monospace'
  ctx.fillText(`ID: ${info.idLabel}`, textX, 190)

  ctx.fillStyle = '#64748b'
  ctx.font = '16px monospace'
  ctx.fillText(`JID/LID: ${info.secondaryId}`, textX, 220)

  // Info boxes grid
  const boxes = [
    { label: 'STATUS', value: info.statusText, color: info.hasSubSession ? '#34d399' : '#38bdf8' },
    { label: 'COMMANDS', value: String(info.commandsCount), color: '#fbbf24' },
    { label: 'DATE', value: info.dateLabel, color: '#e2e8f0' }
  ]

  const startY = 285
  const boxW = 200
  const boxH = 92
  const gap = 18

  boxes.forEach((b, idx) => {
    const bx = textX + idx * (boxW + gap)
    if (bx + boxW > width - 52) return
    drawRoundedRect(ctx, bx, startY, boxW, boxH, 14)
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)'
    ctx.stroke()

    ctx.fillStyle = '#94a3b8'
    ctx.font = 'bold 13px sans-serif'
    ctx.fillText(b.label, bx + 16, startY + 28)

    ctx.fillStyle = b.color
    ctx.font = 'bold 21px sans-serif'
    ctx.fillText(String(b.value).slice(0, 16), bx + 16, startY + 64)
  })

  return canvas.toBuffer('image/png')
}

// ───────────────────────── Plugin Handler ─────────────────────────
export default async function handler(m, { conn, args = [], usedPrefix = '.', command = 'botcard' }) {
  // Count command usage per sender (PN or LID)
  const senderPn = extractPhone(m?.senderPn) || extractPhone(m?.sender)
  const senderKey = senderPn || normalizeId(m?.sender)
  if (senderKey) {
    const s = getOrCreateUserStat(senderKey)
    s.commands = Number(s.commands || 0) + 1
    saveStats()
  }

  const cmd = String(command || '').toLowerCase()
  if (!['botcard', 'idcard', 'card'].includes(cmd)) return

  const info = resolveTargetIdentity(m, args)

  // Optional profile picture fetch
  try {
    if (typeof conn?.profilePictureUrl === 'function' && info.rawId.includes('@')) {
      info.avatarUrl = await conn.profilePictureUrl(info.rawId, 'image').catch(() => null)
    }
  } catch {}

  try {
    const buffer = await renderBotCard(info, globalThis.config?.botName || 'Saziki Bot')
    await conn.sendMessage(
      m.chat,
      {
        image: buffer,
        caption: [
          `🪪 *بطاقة الهوية*`,
          `• الاسم: *${info.displayName}*`,
          `• المعرّف: \`${info.idLabel}\``,
          `• النوع: *${info.statusText}*`,
          `• عدد الأوامر: \`${info.commandsCount}\``,
          `• التاريخ: \`${info.dateLabel}\``,
          `• الاستعمال: \`${usedPrefix}${command} [@منشن | رد | رقم]\``
        ].join('\n')
      },
      { quoted: m }
    )
  } catch (err) {
    return m.reply(`❌ تعذر توليد البطاقة:\n\`${err?.message || String(err)}\``)
  }
}

handler.command = ['botcard', 'idcard', 'card']
handler.tags = ['tools', 'info']
handler.help = ['botcard [@user | reply | phone]']
