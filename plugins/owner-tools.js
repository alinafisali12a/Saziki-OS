import { ensureTools, toolStatus, installYtDlp } from '../lib/installer.js'

let handler = async (m, { args }) => {
  const action = String(args?.[0] || '').toLowerCase()

  await m.reply('Checking download tools...').catch(() => {})

  if (action === 'install' || action === 'update' || action === 'reinstall') {
    const installed = await installYtDlp({ force: true })
    await m.reply(
      installed
        ? `yt-dlp installed:\n${installed}`
        : 'yt-dlp installation failed. Check the bot logs for details.'
    )
    return
  }

  await ensureTools().catch(() => null)
  const status = await toolStatus()
  const lines = [
    '*Download Tools*',
    '',
    `Bin folder: ${status.binFolder}`,
    `Auto install: ${status.autoInstall ? 'enabled' : 'disabled'}`,
    `yt-dlp: ${status.ytdlp || 'not available'}`,
    `ffmpeg: ${status.ffmpeg || 'not available'}`
  ]
  await m.reply(lines.join('\n'))
}

handler.help = ['installtools', 'tools status']
handler.tags = ['owner']
handler.command = ['installtools', 'toolstatus']
handler.owner = true
handler.description = 'Periksa atau pasang ulang binary download (yt-dlp) tanpa terminal (khusus owner)'

export default handler
