import { queueStats } from '../lib/queue.js'
import { format, uptime, TZ } from '../lib/dates.js'

let handler = async (m) => {
  const q = queueStats()
  await m.reply(
    `📊 *Queue status*\n` +
    `⬇️ Downloads: ${q.downloads.running}/${q.downloads.concurrency} running · ${q.downloads.waiting} waiting\n` +
    `⚙️ Processing: ${q.process.running}/${q.process.concurrency} running · ${q.process.waiting} waiting\n\n` +
    `🕒 ${format(new Date(), 'YYYY-MM-DD HH:mm:ss')} (${TZ})\n` +
    `⏱ Uptime: ${uptime(process.uptime() * 1000)}`
  )
}
handler.help = ['queue']
handler.tags = ['tools']
handler.command = ['queue', 'status']
export default handler
