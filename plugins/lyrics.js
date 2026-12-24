// .lyrics <song> - lyrics via LRCLIB (free, no key)
const UA = 'SazikiBot/1.0 (https://github.com/saziki-bot)'
const API = 'https://lrclib.net/api'
const CHUNK = 3500

const get = async (url) => {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export const clean = (s) => String(s || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()

export const pickBest = (list) => {
  if (!Array.isArray(list)) return null
  return list.find((x) => x && !x.instrumental && clean(x.plainLyrics)) || null
}

export const split = (text, size = CHUNK) => {
  const out = []
  let cur = ''
  for (const para of text.split('\n\n')) {
    if ((cur + '\n\n' + para).length > size && cur) { out.push(cur); cur = para } else cur = cur ? `${cur}\n\n${para}` : para
    while (cur.length > size) { out.push(cur.slice(0, size)); cur = cur.slice(size) }
  }
  if (cur) out.push(cur)
  return out
}

let handler = async (m, { conn, text, usedPrefix, command }) => {
  const q = (text || '').trim()
  if (!q) return m.reply(`✦ *LYRICS*\n\n◈ ${usedPrefix}${command} <song name or "artist - song">\n▷ _Example: ${usedPrefix}${command} Imagine Dragons Believer_`)
  await m.react?.('⏳')
  try {
    let hit = null
    const dash = q.split(/\s+-\s+/)
    if (dash.length === 2) {
      const [a, t] = dash
      hit = pickBest(await get(`${API}/search?artist_name=${encodeURIComponent(a)}&track_name=${encodeURIComponent(t)}`))
    }
    if (!hit) hit = pickBest(await get(`${API}/search?q=${encodeURIComponent(q)}`))
    if (!hit) {
      m.skipLimit = true
      await m.react?.('✕')
      return m.reply('〘 ✕ 〙 *No lyrics found.* Try "artist - song".')
    }
    const lyrics = clean(hit.plainLyrics)
    const head = `✦ *${hit.trackName}*\n◈ ${hit.artistName}${hit.albumName ? ` · ${hit.albumName}` : ''}\n`
    const parts = split(lyrics)
    for (let i = 0; i < parts.length; i++) {
      await conn.sendMessage(m.chat, { text: (i === 0 ? head + '\n' : '') + parts[i] + (parts.length > 1 ? `\n\n_(${i + 1}/${parts.length})_` : '') }, { quoted: i === 0 ? m.raw : undefined })
    }
    await m.react?.('✓')
  } catch (e) {
    m.skipLimit = true
    await m.react?.('✕')
    return m.reply('〘 ✕ 〙 *Lyrics service is unavailable right now.* Try again later.')
  }
}

handler.help = ['lyrics']
handler.tags = ['tools']
handler.command = ['lyrics', 'lirik', 'lyric']
handler.cooldown = 5
handler.description = 'Song lyrics (LRCLIB)'

export default handler
