import { reloadPlugins, pluginStats } from '../lib/plugin-runtime.js'

let handler = async (m, { args }) => {
  const target = args[0]
  const result = await reloadPlugins(target)
  const stats = pluginStats()
  const lines = [
    '*Plugin Reload*',
    '',
    `Dimuat ulang: ${result.reloaded}`,
    `Gagal: ${result.failed}`,
    `Total plugin: ${stats.plugins}`,
    `Total perintah: ${stats.commands}`
  ]
  if (result.errors.length) {
    lines.push('', '*Error:*', ...result.errors.map((err) => `- ${err}`))
  }
  await m.reply(lines.join('\n'))
}

handler.help = ['reload']
handler.tags = ['owner']
handler.command = ['reload', 'reloadplugin']
handler.owner = true
handler.description = 'Memuat ulang seluruh plugin tanpa restart (khusus owner)'

export default handler
