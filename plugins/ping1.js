// .ping1 [quick] - OWNER ONLY. Real hosting resources: container RAM / CPU limits (cgroup),
// bot folder disk usage, process memory, latency and real download/upload speed.
// Nothing is estimated: if a value cannot be read it is shown as "n/a".
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'

const MB = 1024 * 1024
const GB = 1024 * MB

export const fmtBytes = (n) => {
  if (!Number.isFinite(n) || n < 0) return 'n/a'
  if (n >= GB) return `${(n / GB).toFixed(2)} GB`
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`
  return `${(n / 1024).toFixed(0)} KB`
}
export const fmtDur = (s) => {
  s = Math.floor(s)
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60)
  return `${d ? d + 'd ' : ''}${h}h ${m}m`
}
export const bar = (pct, n = 10) => {
  const f = Math.max(0, Math.min(n, Math.round((pct / 100) * n)))
  return '█'.repeat(f) + '░'.repeat(n - f)
}

const readNum = (file) => {
  try {
    const t = fs.readFileSync(file, 'utf8').trim()
    if (!t || t === 'max') return null
    const v = Number(t)
    return Number.isFinite(v) ? v : null
  } catch { return null }
}
const readText = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }

// ---------- memory ----------
export const readMemory = () => {
  const host = { total: os.totalmem(), free: os.freemem() }
  let limit = readNum('/sys/fs/cgroup/memory.max')
  let used = readNum('/sys/fs/cgroup/memory.current')
  let src = 'cgroup v2'
  if (used === null) {
    limit = readNum('/sys/fs/cgroup/memory/memory.limit_in_bytes')
    used = readNum('/sys/fs/cgroup/memory/memory.usage_in_bytes')
    src = 'cgroup v1'
  }
  // A "limit" bigger than the host RAM means no real container limit
  if (limit !== null && limit >= host.total) limit = null
  if (used === null) return { src: 'host', limit: host.total, used: host.total - host.free, container: false, host }
  return { src, limit, used, container: true, host }
}

// ---------- cpu ----------
const cpuLimitCores = () => {
  const t = readText('/sys/fs/cgroup/cpu.max')
  if (t) {
    const [q, p] = t.trim().split(/\s+/)
    if (q && q !== 'max' && Number(p) > 0) return Number(q) / Number(p)
    return null
  }
  const q = readNum('/sys/fs/cgroup/cpu/cpu.cfs_quota_us')
  const p = readNum('/sys/fs/cgroup/cpu/cpu.cfs_period_us')
  return q && q > 0 && p ? q / p : null
}
const cgroupCpuUsec = () => {
  const t = readText('/sys/fs/cgroup/cpu.stat')
  const m = t && t.match(/usage_usec\s+(\d+)/)
  if (m) return Number(m[1])
  const ns = readNum('/sys/fs/cgroup/cpuacct/cpuacct.usage') ?? readNum('/sys/fs/cgroup/cpu/cpuacct.usage')
  return ns === null ? null : ns / 1000
}
export const sampleCpu = async (ms = 1000) => {
  const limit = cpuLimitCores()
  const a = cgroupCpuUsec()
  const t0 = process.hrtime.bigint()
  await new Promise((r) => setTimeout(r, ms))
  const b = cgroupCpuUsec()
  const elapsedUs = Number(process.hrtime.bigint() - t0) / 1000
  if (a !== null && b !== null) {
    const cores = (b - a) / elapsedUs
    return { cores, pctOfLimit: limit ? (cores / limit) * 100 : null, limit, src: 'cgroup' }
  }
  return { cores: null, pctOfLimit: null, limit, src: 'n/a' }
}

// ---------- disk ----------
const run = (cmd, args, timeout = 20000) => new Promise((resolve) => {
  let out = ''
  let p
  try { p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return resolve(null) }
  const t = setTimeout(() => { p.kill('SIGKILL'); resolve(null) }, timeout)
  p.stdout.on('data', (d) => { out += d })
  p.on('error', () => { clearTimeout(t); resolve(null) })
  p.on('close', () => { clearTimeout(t); resolve(out) })
})

export const parseDu = (out) => {
  const first = String(out || '').trim().split(/\s+/)[0]
  if (!/^\d+$/.test(first)) return null
  return Number(first) * 1024
}
export const parseDf = (out) => {
  const line = String(out || '').trim().split('\n').pop()
  const p = line.trim().split(/\s+/)
  if (p.length < 4) return null
  const total = Number(p[1]) * 1024, used = Number(p[2]) * 1024, avail = Number(p[3]) * 1024
  return [total, used, avail].every(Number.isFinite) ? { total, used, avail } : null
}

export const readDisk = async (root = process.cwd()) => {
  const [whole, df] = await Promise.all([run('du', ['-sk', root]), run('df', ['-Pk', root])])
  const parts = []
  for (const name of ['node_modules', 'database', 'tmp', 'media', 'sessions', 'session', 'bin', 'lib', 'plugins']) {
    const dir = path.join(root, name)
    if (!fs.existsSync(dir)) continue
    const size = parseDu(await run('du', ['-sk', dir], 15000))
    if (size !== null) parts.push({ name, size })
  }
  parts.sort((a, b) => b.size - a.size)
  return { used: parseDu(whole), fs: parseDf(df), parts: parts.slice(0, 5) }
}

// ---------- network ----------
const tcpLatency = (host, port = 443, timeout = 4000) => new Promise((resolve) => {
  const t0 = process.hrtime.bigint()
  const s = net.connect({ host, port })
  const done = (v) => { s.destroy(); resolve(v) }
  s.setTimeout(timeout, () => done(null))
  s.on('connect', () => done(Number(process.hrtime.bigint() - t0) / 1e6))
  s.on('error', () => done(null))
})

export const latency = async (host, n = 3) => {
  const vals = []
  for (let i = 0; i < n; i++) { const v = await tcpLatency(host); if (v !== null) vals.push(v) }
  if (!vals.length) return null
  return { min: Math.min(...vals), avg: vals.reduce((a, b) => a + b, 0) / vals.length, lost: n - vals.length }
}

export const mbps = (bytes, ms) => (ms > 0 ? (bytes * 8) / (ms / 1000) / 1e6 : null)

export const downloadSpeed = async (maxBytes = 20 * MB, maxMs = 12000) => {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), maxMs)
  try {
    const t0 = Date.now()
    const res = await fetch(`https://speed.cloudflare.com/__down?bytes=${maxBytes}`, { signal: ctrl.signal, cache: 'no-store' })
    if (!res.ok) return null
    let got = 0
    let tFirst = null
    for await (const chunk of res.body) {
      if (tFirst === null) tFirst = Date.now()
      got += chunk.length
    }
    const end = Date.now()
    return { mbps: mbps(got, Math.max(1, end - (tFirst ?? t0))), bytes: got }
  } catch {
    return null
  } finally { clearTimeout(timer) }
}

export const uploadSpeed = async (bytes = 5 * MB, maxMs = 12000) => {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), maxMs)
  try {
    const body = Buffer.alloc(bytes, 97)
    const t0 = Date.now()
    const res = await fetch('https://speed.cloudflare.com/__up', { method: 'POST', body, signal: ctrl.signal, headers: { 'content-type': 'application/octet-stream' } })
    await res.arrayBuffer()
    if (!res.ok) return null
    return { mbps: mbps(bytes, Math.max(1, Date.now() - t0)), bytes }
  } catch {
    return null
  } finally { clearTimeout(timer) }
}

const line = (k, v) => `◈ ${k}: ${v}`

let handler = async (m, { conn, args }) => {
  const quick = /^(quick|fast|q)$/i.test(args[0] || '')
  await m.react?.('⏳')
  try {
    const [cpu, disk, wa, cf] = await Promise.all([sampleCpu(1000), readDisk(), latency('web.whatsapp.com'), latency('speed.cloudflare.com')])
    const mem = readMemory()
    const pm = process.memoryUsage()

    const out = ['✦ *HOSTING RESOURCES*', '']

    // RAM
    out.push('✦ *RAM*')
    if (mem.container && mem.limit) {
      const pct = (mem.used / mem.limit) * 100
      out.push(line('Limit', fmtBytes(mem.limit)))
      out.push(line('Used', `${fmtBytes(mem.used)} (${pct.toFixed(1)}%)`))
      out.push(line('Free', fmtBytes(mem.limit - mem.used)))
      out.push(`▷ ${bar(pct)} _${mem.src}_`)
    } else if (mem.container) {
      out.push(line('Used by container', fmtBytes(mem.used)))
      out.push(line('Container limit', 'not exposed (host RAM ' + fmtBytes(mem.host.total) + ')'))
    } else {
      out.push(line('Host RAM', `${fmtBytes(mem.used)} / ${fmtBytes(mem.limit)}`))
      out.push('▷ _Container limit unreadable: these are HOST numbers._')
    }
    out.push(line('Bot process', `RSS ${fmtBytes(pm.rss)} · heap ${fmtBytes(pm.heapUsed)}`))
    out.push('')

    // CPU
    out.push('✦ *CPU*')
    if (cpu.cores !== null) {
      out.push(line('Now', `${(cpu.cores * 100).toFixed(1)}% of 1 core`))
      out.push(line('Limit', cpu.limit ? `${(cpu.limit * 100).toFixed(0)}% (${cpu.limit.toFixed(2)} cores)` : 'not limited / not exposed'))
      if (cpu.pctOfLimit !== null) out.push(`▷ ${bar(cpu.pctOfLimit)} _${cpu.pctOfLimit.toFixed(1)}% of your limit_`)
    } else {
      out.push(line('Container usage', 'n/a (cgroup not readable)'))
    }
    out.push(line('Host cores', `${os.cpus().length} × ${os.cpus()[0]?.model?.replace(/\s+/g, ' ').trim() || 'unknown'}`))
    out.push('')

    // Disk
    out.push('✦ *DISK*')
    out.push(line('Bot folder', disk.used !== null ? fmtBytes(disk.used) : 'n/a'))
    const quota = Number(process.env.PANEL_DISK_LIMIT_MB) * MB
    if (quota > 0 && disk.used !== null) {
      const pct = (disk.used / quota) * 100
      out.push(line('Panel quota', `${fmtBytes(quota)} (${pct.toFixed(1)}% used)`))
      out.push(`▷ ${bar(pct)}`)
    }
    if (disk.fs) out.push(line('Filesystem', `${fmtBytes(disk.fs.used)} used / ${fmtBytes(disk.fs.total)} · free ${fmtBytes(disk.fs.avail)}`))
    for (const p of disk.parts) out.push(`> ${p.name}: ${fmtBytes(p.size)}`)
    out.push('▷ _Filesystem line is the real disk the bot sits on; the panel quota may differ (set PANEL_DISK_LIMIT_MB to show it)._')
    out.push('')

    // Network
    out.push('✦ *NETWORK*')
    out.push(line('WhatsApp ping', wa ? `${wa.avg.toFixed(0)} ms (min ${wa.min.toFixed(0)}${wa.lost ? `, lost ${wa.lost}/3` : ''})` : 'unreachable'))
    out.push(line('Cloudflare ping', cf ? `${cf.avg.toFixed(0)} ms` : 'unreachable'))
    if (!quick) {
      const dl = await downloadSpeed()
      const ul = await uploadSpeed()
      out.push(line('Download', dl ? `${dl.mbps.toFixed(1)} Mbps (${(dl.mbps / 8).toFixed(1)} MB/s)` : 'failed'))
      out.push(line('Upload', ul ? `${ul.mbps.toFixed(1)} Mbps (${(ul.mbps / 8).toFixed(1)} MB/s)` : 'failed'))
      out.push('▷ _Speed test uses ~25 MB of traffic. Use quick to skip it._')
    }
    out.push('')

    out.push('✦ *SYSTEM*')
    out.push(line('Bot uptime', fmtDur(process.uptime())))
    out.push(line('Host uptime', fmtDur(os.uptime())))
    out.push(line('Node', `${process.version} · ${process.platform}/${process.arch}`))

    await m.reply(out.join('\n'))
    await m.react?.('✓')
  } catch (e) {
    await m.react?.('✕')
    await m.reply(`〘 ✕ 〙 *Could not read resources:* ${e.message}`)
  }
}

handler.help = ['ping1']
handler.tags = ['owner']
handler.command = ['ping1', 'resources', 'sysres']
handler.owner = true
handler.description = 'Owner: real hosting resources and speed'

export default handler
