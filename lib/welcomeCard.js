import { createCanvas, loadImage } from 'canvas'
import fs from 'node:fs'
import path from 'node:path'
import axios from 'axios'
import config, { rootDir } from '../config.js'

function resolveMediaPath(mediaPath) {
  if (!mediaPath) return null
  if (path.isAbsolute(mediaPath)) return mediaPath
  return path.resolve(rootDir || process.cwd(), mediaPath)
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

async function fetchAvatarBuffer(conn, jid) {
  try {
    const url = await conn?.profilePictureUrl?.(jid, 'image').catch(() => null)
    if (!url) return null
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 10000
    })
    return Buffer.from(res.data)
  } catch {
    return null
  }
}

async function loadCustomBackground(type = 'welcome', customPath = null) {
  const configuredPath =
    customPath ||
    (type === 'goodbye' ? config?.goodbye?.image : config?.welcome?.image)

  const fullPath = resolveMediaPath(configuredPath)
  if (fullPath && fs.existsSync(fullPath)) {
    try {
      return await loadImage(fullPath)
    } catch {
      // fall through to gradient background
    }
  }
  return null
}

/**
 * type: 'welcome' | 'goodbye'
 */
export async function buildWelcomeCard({
  conn,
  userJid,
  userName = 'Member',
  groupName = 'Group',
  memberCount = null,
  type = 'welcome',
  bgPath = null
}) {
  const width = 900
  const height = 420
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')

  const isGoodbye = type === 'goodbye'
  const accentColor = isGoodbye ? '#fb7185' : '#38bdf8'
  const badgeText = isGoodbye ? 'GOODBYE MEMBER' : 'WELCOME TO THE GROUP'

  // 1. Custom image background from config.js (or fallback gradient)
  const bgImg = await loadCustomBackground(type, bgPath)
  if (bgImg) {
    // Cover fit so the custom image fills 900x420 cleanly without distortion
    const scale = Math.max(width / bgImg.width, height / bgImg.height)
    const drawW = bgImg.width * scale
    const drawH = bgImg.height * scale
    const drawX = (width - drawW) / 2
    const drawY = (height - drawH) / 2
    ctx.drawImage(bgImg, drawX, drawY, drawW, drawH)

    // Dark overlay so text and avatar pop clearly over any image
    const overlay = ctx.createLinearGradient(0, 0, width, height)
    overlay.addColorStop(0, 'rgba(9, 13, 22, 0.72)')
    overlay.addColorStop(1, 'rgba(9, 13, 22, 0.52)')
    ctx.fillStyle = overlay
    ctx.fillRect(0, 0, width, height)
  } else {
    const bg = ctx.createLinearGradient(0, 0, width, height)
    bg.addColorStop(0, '#0f172a')
    bg.addColorStop(0.55, '#1e1b4b')
    bg.addColorStop(1, '#090d16')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, width, height)
  }

  // Subtle glass card frame
  ctx.save()
  drawRoundedRect(ctx, 26, 26, width - 52, height - 52, 26)
  ctx.fillStyle = 'rgba(15, 23, 42, 0.45)'
  ctx.fill()
  ctx.lineWidth = 2
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)'
  ctx.stroke()
  ctx.restore()

  // 2. Avatar circle on the left
  const avatarSize = 186
  const avatarX = 82
  const avatarY = (height - avatarSize) / 2
  const cx = avatarX + avatarSize / 2
  const cy = avatarY + avatarSize / 2
  const radius = avatarSize / 2

  ctx.save()
  ctx.beginPath()
  ctx.arc(cx, cy, radius + 5, 0, Math.PI * 2)
  ctx.lineWidth = 5
  ctx.strokeStyle = accentColor
  ctx.stroke()

  ctx.beginPath()
  ctx.arc(cx, cy, radius, 0, Math.PI * 2)
  ctx.clip()

  const avatarBuf = await fetchAvatarBuffer(conn, userJid)
  if (avatarBuf) {
    try {
      const img = await loadImage(avatarBuf)
      ctx.drawImage(img, avatarX, avatarY, avatarSize, avatarSize)
    } catch {
      ctx.fillStyle = '#1e293b'
      ctx.fillRect(avatarX, avatarY, avatarSize, avatarSize)
    }
  } else {
    ctx.fillStyle = '#1e293b'
    ctx.fillRect(avatarX, avatarY, avatarSize, avatarSize)
    ctx.fillStyle = '#e2e8f0'
    ctx.font = 'bold 58px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(userName || '?').slice(0, 1).toUpperCase(), cx, cy)
  }
  ctx.restore()

  // 3. Text information on the right
  const textX = 310
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'

  ctx.fillStyle = accentColor
  ctx.font = 'bold 20px sans-serif'
  ctx.fillText(badgeText, textX, 118)

  ctx.fillStyle = '#ffffff'
  ctx.font = 'bold 42px sans-serif'
  ctx.fillText(String(userName || 'Member').slice(0, 24), textX, 178)

  ctx.fillStyle = '#e2e8f0'
  ctx.font = '25px sans-serif'
  ctx.fillText(`Group: ${String(groupName || 'Group').slice(0, 32)}`, textX, 232)

  if (memberCount !== null && memberCount !== undefined) {
    ctx.fillStyle = '#cbd5e1'
    ctx.font = '21px sans-serif'
    ctx.fillText(`Members: ${memberCount}`, textX, 276)
  }

  // Bottom accent bar
  ctx.fillStyle = accentColor
  drawRoundedRect(ctx, textX, 304, 240, 6, 3)
  ctx.fill()

  return canvas.toBuffer('image/png')
}
