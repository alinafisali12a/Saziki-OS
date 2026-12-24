// .setwelcome / .setbye - custom welcome & goodbye message per group
import { requireGroup, requireAdmin } from '../lib/group-tools.js'
import { getCustom, setCustom, clearCustom, saveImage, MAX_TEXT } from '../lib/welcomeText.js'

const HELP = (p, cmd) => [
  `✦ *${cmd === 'setwelcome' ? 'CUSTOM WELCOME' : 'CUSTOM GOODBYE'}*`,
  '',
  `◈ ${p}${cmd} <text>  - set the message`,
  `◈ ${p}${cmd} show  - preview current`,
  `◈ ${p}${cmd} reset  - back to default`,
  `◈ Reply to an image with ${p}${cmd} [text] - use it as picture`,
  `◈ ${p}${cmd} noimage  - remove the picture`,
  '',
  '> Placeholders: {user} {group} {count} {desc}',
  `▷ _Example: ${p}${cmd} Welcome {user} to *{group}*! You are member #{count}_`,
  '',
  '> Turn the feature on/off with the welcome / goodbye toggle.'
].join('\n')

let handler = async (m, { conn, args, text, usedPrefix, command, isOwner }) => {
  if (!(await requireGroup(m))) return
  if (!(await requireAdmin(m, isOwner))) return

  const kind = command === 'setwelcome' ? 'welcome' : 'bye'
  const raw = (text || '').trim()
  const first = (args[0] || '').toLowerCase()

  if (first === 'reset') {
    const had = clearCustom(m.chat, kind)
    return m.reply(had ? '〘 ✓ 〙 *Back to the default message.*' : '〘 ⚠ 〙 *Nothing custom was set.*')
  }

  if (first === 'noimage') {
    const cur = getCustom(m.chat, kind)
    if (!cur?.image) return m.reply('〘 ⚠ 〙 *No picture is set.*')
    setCustom(m.chat, kind, { image: null })
    return m.reply('〘 ✓ 〙 *Picture removed.*')
  }

  if (first === 'show') {
    const cur = getCustom(m.chat, kind)
    if (!cur) return m.reply('〘 ⚠ 〙 *Default message is in use.*')
    return m.reply(`✦ *CURRENT*\n\n${cur.text || '_(no text)_'}\n\n◈ Picture: ${cur.image ? 'yes' : 'no'}`)
  }

  const q = m.quoted
  const hasImage = q && /image/i.test(q.mtype || '')
  if (!raw && !hasImage) return m.reply(HELP(usedPrefix, command))

  if (raw.length > MAX_TEXT) return m.reply(`〘 ✕ 〙 *Text too long (max ${MAX_TEXT} chars).*`)

  let image
  if (hasImage) {
    try {
      const buf = await q.download()
      if (!buf?.length) throw new Error('empty')
      image = saveImage(m.chat, kind, buf)
    } catch {
      return m.reply('〘 ✕ 〙 *Could not read that image.*')
    }
  }

  setCustom(m.chat, kind, { text: raw || undefined, image })
  return m.reply(`〘 ✓ 〙 *Saved.*\n▷ _Use ${usedPrefix}${command} show to preview._`)
}

handler.help = ['setwelcome', 'setbye']
handler.tags = ['group']
handler.command = ['setwelcome', 'setbye', 'setgoodbye']
handler.group = true
handler.description = 'Custom welcome / goodbye message per group'

export default handler
