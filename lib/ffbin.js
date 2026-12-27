// Makes sure ffmpeg + ffprobe are reachable by EVERY child process (yt-dlp, voip, tv, fluent-ffmpeg ...)
// even on hosts without them (Railway, containers). Import this file first in index.js.
//
// Order: system ffmpeg on PATH  ->  npm packages ffmpeg-static / ffprobe-static.
// The static binaries are symlinked into <cwd>/bin/ffbin and that folder is put at the front of PATH,
// and FFMPEG_PATH / FFPROBE_PATH are exported for code that reads them.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const IS_WIN = process.platform === 'win32'

const onPath = (name) => {
  const exe = IS_WIN ? `${name}.exe` : name
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    try {
      const f = path.join(dir, exe)
      fs.accessSync(f, fs.constants.X_OK)
      return f
    } catch {}
  }
  return null
}

const tryRequire = (name) => { try { return require(name) } catch { return null } }

const staticPaths = () => {
  const ff = tryRequire('ffmpeg-static')
  const fp = tryRequire('ffprobe-static')
  const ffmpeg = typeof ff === 'string' ? ff : ff?.default || null
  const ffprobe = fp?.path || fp?.default?.path || null
  return {
    ffmpeg: ffmpeg && fs.existsSync(ffmpeg) ? ffmpeg : null,
    ffprobe: ffprobe && fs.existsSync(ffprobe) ? ffprobe : null
  }
}

const link = (dir, name, target) => {
  const dest = path.join(dir, IS_WIN ? `${name}.exe` : name)
  try {
    try { fs.chmodSync(target, 0o755) } catch {}
    try { fs.unlinkSync(dest) } catch {}
    fs.symlinkSync(target, dest)
    return dest
  } catch {
    try { fs.copyFileSync(target, dest); fs.chmodSync(dest, 0o755); return dest } catch { return null }
  }
}

export const setupFfmpeg = () => {
  const status = { ffmpeg: onPath('ffmpeg'), ffprobe: onPath('ffprobe'), source: 'system' }
  if (status.ffmpeg && status.ffprobe) {
    process.env.FFMPEG_PATH ||= status.ffmpeg
    process.env.FFPROBE_PATH ||= status.ffprobe
    return status
  }

  const st = staticPaths()
  const dir = path.join(process.cwd(), 'bin', 'ffbin')
  const used = []
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}

  if (!status.ffmpeg && st.ffmpeg) { status.ffmpeg = link(dir, 'ffmpeg', st.ffmpeg); used.push('ffmpeg-static') }
  if (!status.ffprobe && st.ffprobe) { status.ffprobe = link(dir, 'ffprobe', st.ffprobe); used.push('ffprobe-static') }

  if (used.length) {
    process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`
    status.source = used.join('+')
  } else {
    status.source = 'missing'
  }
  if (status.ffmpeg) process.env.FFMPEG_PATH ||= status.ffmpeg
  if (status.ffprobe) process.env.FFPROBE_PATH ||= status.ffprobe
  return status
}

export const ffbinStatus = setupFfmpeg()
console.log(`[ffbin] ffmpeg=${ffbinStatus.ffmpeg || 'NOT FOUND'} ffprobe=${ffbinStatus.ffprobe || 'NOT FOUND'} (${ffbinStatus.source})`)
export default ffbinStatus
