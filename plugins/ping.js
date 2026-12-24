import os from 'node:os'
import { performance } from 'node:perf_hooks'
import config from '../config.js'
import { getPlugins } from '../handler.js'

const formatUptime = (seconds) => {
  const sec = Math.floor(Number(seconds) || 0)
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`, `${s}s`].filter(Boolean).join(' ')
}

const formatBytes = (bytes) => {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

const buildBar = (used, total, length = 10) => {
  const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0
  const filled = Math.round((percent / 100) * length)
  const bar = '▰'.repeat(filled) + '▱'.repeat(Math.max(0, length - filled))
  return `${bar} ${percent}%`
}

const speedGrade = (ms) => {
  if (ms < 250) return 'Optimal ⚡'
  if (ms < 600) return 'Stable ✓'
  return 'High Load ⏳'
}

let handler = async (m, { conn }) => {
  const startWall = Date.now()
  const startPerf = performance.now()

  const sent = await conn
    .sendMessage(
      m.chat,
      { text: '✦ *Measuring system telemetry and network latency...*' },
      { quoted: m.raw || m }
    )
    .catch(() => null)

  const rtt = Date.now() - startWall
  const internalMs = (performance.now() - (startPerf + rtt)).toFixed(2)

  const mem = process.memoryUsage()
  const totalRam = os.totalmem()
  const usedRam = totalRam - os.freemem()

  const cpus = os.cpus() || []
  const cpuCores = cpus.length || 1
  const cpuModel = (cpus[0]?.model || 'Generic Processor')
    .replace(/\(R\)|\(TM\)|CPU|Processor/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  const loadAvg = os.loadavg()[0]?.toFixed(2) || '0.00'

  const botName = (config.botName || 'Saziki').toUpperCase()
  const pluginCount = getPlugins()?.size || 0
  const version = config.version || '1.0.0'

  const responseText = [
    `⌘ *${botName} 𝗦𝗬𝗦𝗧𝗘𝗠 𝗦𝗧𝗔𝗧𝗨𝗦* ⌘`,
    '',
    '✦ *𝗡𝗘𝗧𝗪𝗢𝗥𝗞 & 𝗟𝗔𝗧𝗘𝗡𝗖𝗬*',
    `> ◈ *Response:* ${rtt} ms (RTT)`,
    `> ◈ *Engine:* ${Math.max(0.01, Number(internalMs)).toFixed(2)} ms`,
    `> ◈ *State:* Online • ${speedGrade(rtt)}`,
    '',
    '✦ *𝗠𝗘𝗠𝗢𝗥𝗬 & 𝗛𝗔𝗥𝗗𝗪𝗔𝗥𝗘*',
    `> ◈ *RAM Load:* ${buildBar(usedRam, totalRam)}`,
    `> ◈ *Server RAM:* ${formatBytes(usedRam)} / ${formatBytes(totalRam)}`,
    `> ◈ *Node Memory:* ${formatBytes(mem.rss)} (RSS) • ${formatBytes(mem.heapUsed)} (Heap)`,
    `> ◈ *Processor:* ${cpuModel} (${cpuCores} Cores)`,
    `> ◈ *System Load:* ${loadAvg}`,
    '',
    '✦ *𝗥𝗨𝗡𝗧𝗜𝗠𝗘 & 𝗘𝗡𝗩𝗜𝗥𝗢𝗡𝗠𝗘𝗡𝗧*',
    `> ◈ *Bot Uptime:* ${formatUptime(process.uptime())}`,
    `> ◈ *Host Uptime:* ${formatUptime(os.uptime())}`,
    `> ◈ *Plugins:* ${pluginCount} Active Modules`,
    `> ◈ *Platform:* ${os.platform()} (${os.arch()}) • Node ${process.version}`,
    `> ◈ *Version:* v${version}`
  ].join('\n')

  try {
    if (sent?.key) {
      await conn.sendMessage(m.chat, {
        text: responseText,
        edit: sent.key
      })
    } else {
      await conn.sendMessage(
        m.chat,
        { text: responseText },
        { quoted: m.raw || m }
      )
    }
  } catch {
    await conn.sendMessage(
      m.chat,
      { text: responseText },
      { quoted: m.raw || m }
    )
  }
}

handler.help = ['ping', 'status']
handler.tags = ['main']
handler.command = ['ping', 'status', 'botstatus']

export default handler