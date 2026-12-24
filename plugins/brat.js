// .brat <text> - "brat" style sticker (lime background, blurred lowercase text), rendered locally with canvas
const SIZE = 512
const PAD = 28
const BG = '#8ACE00'

const loadCanvas = async () => {
  for (const name of ['canvas', '@napi-rs/canvas']) {
    try {
      const mod = await import(name)
      const fn = mod.createCanvas || mod.default?.createCanvas
      if (fn) return fn
    } catch {}
  }
  throw new Error('canvas not installed')
}

export const wrapWords = (ctx, text, maxW) => {
  const lines = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const test = line ? `${line} ${word}` : word
      if (ctx.measureText(test).width <= maxW || !line) line = test
      else { lines.push(line); line = word }
    }
    lines.push(line)
  }
  return lines
}

// Find the biggest font size where the wrapped text fits the square
export const fit = (ctx, text, box) => {
  for (let size = 150; size >= 14; size -= 4) {
    ctx.font = `${size}px sans-serif`
    const lines = wrapWords(ctx, text, box)
    const wide = lines.every((l) => ctx.measureText(l).width <= box)
    if (wide && lines.length * size * 1.15 <= box) return { size, lines }
  }
  ctx.font = '14px sans-serif'
  return { size: 14, lines: wrapWords(ctx, text, box) }
}

export const render = async (raw) => {
  const createCanvas = await loadCanvas()
  const canvas = createCanvas(SIZE, SIZE)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = BG
  ctx.fillRect(0, 0, SIZE, SIZE)
  const text = raw.toLowerCase()
  const box = SIZE - PAD * 2
  const { size, lines } = fit(ctx, text, box)
  ctx.font = `${size}px sans-serif`
  ctx.fillStyle = '#000'
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  ctx.filter = 'blur(1.4px)'
  lines.forEach((l, i) => ctx.fillText(l, PAD, PAD + i * size * 1.15))
  return canvas.toBuffer('image/png')
}

let handler = async (m, { conn, text, usedPrefix, command }) => {
  const q = (text || m.quoted?.text || '').trim()
  if (!q) return m.reply(`✦ *BRAT*\n\n◈ ${usedPrefix}${command} <text>\n▷ _Example: ${usedPrefix}${command} hello world_`)
  if (q.length > 250) { m.skipLimit = true; return m.reply('〘 ✕ 〙 *Text too long (max 250 chars).*') }
  try {
    const png = await render(q)
    await conn.sendSticker(m.chat, png, { packname: 'SazikiBot', author: 'brat' }, m.raw)
  } catch (e) {
    m.skipLimit = true
    return m.reply('〘 ✕ 〙 *Could not create the sticker.*')
  }
}

handler.help = ['brat']
handler.tags = ['sticker']
handler.command = ['brat']
handler.cooldown = 4
handler.description = 'Brat style text sticker'

export default handler
