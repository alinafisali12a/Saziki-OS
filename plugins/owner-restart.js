import config from '../config.js'
import { requestRestart } from '../lib/runtime.js'

let handler = async (m, { conn, args }) => {
  const reason = args.join(' ').trim() || 'manual'
  await m.reply(`Merestart bot (${reason})...`)
  setTimeout(() => {
    requestRestart(reason).catch(() => {})
  }, 500)
}

handler.help = ['restart']
handler.tags = ['owner']
handler.command = ['restart', 'rebootbot']
handler.owner = true
handler.description = 'Merestart koneksi bot (khusus owner)'

export default handler
