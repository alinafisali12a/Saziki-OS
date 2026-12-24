// .ytdiag [youtube url] - OWNER ONLY. Shows why YouTube downloads fail on this server.
// Tests several yt-dlp strategies and reports how many formats each one returns.
// Cookie file contents are never read out; only presence, size and age are shown.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { ensureYtDlp } from '../lib/installer.js'

const ROOT = process.cwd()
const COOKIES = [
  path.join(ROOT, 'database', 'youtube-cookies.txt'),
  path.join(ROOT, 'database', 'cookies.txt'),
  path.join(ROOT, 'cookies.txt')
]
const DEFAULT_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'

const exec = (file, args, timeout = 60000) => new Promise((resolve) => {
  execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
    resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') + (err && !stderr ? err.message : '') })
  })
})

export const countFormats = (out) =>
  String(out).split('\n').filter((l) => /^\S+\s+(mp4|m4a|webm|mhtml|3gp|mp3|opus)\s/i.test(l.trim()) && !/storyboard|mhtml/i.test(l)).length

export const firstError = (text) => {
  const line = String(text).split('\n').find((l) => /ERROR/i.test(l)) || ''
  return line.replace(/^ERROR:\s*(\[[^\]]+\]\s*[\w-]+:\s*)?/i, '').trim().slice(0, 90)
}

let handler = async (m, { args }) => {
  const url = /youtu/i.test(args[0] || '') ? args[0] : DEFAULT_URL
  await m.react?.('⏳')
  const bin = await ensureYtDlp().catch(() => null)
  if (!bin) { await m.react?.('✕'); return m.reply('〘 ✕ 〙 *yt-dlp is not installed.*') }

  const [ver, ff] = await Promise.all([exec(bin, ['--version'], 15000), exec('ffmpeg', ['-version'], 8000)])
  const cookie = COOKIES.find((f) => fs.existsSync(f))
  let cookieLine = 'none'
  if (cookie) {
    const st = fs.statSync(cookie)
    cookieLine = `${path.basename(cookie)} · ${Math.round(st.size / 1024)} KB · ${Math.floor((Date.now() - st.mtimeMs) / 86400000)}d old`
  }

  const base = ['--no-warnings', '--no-cache-dir', '--no-playlist', '--socket-timeout', '20', '--retries', '1', '--js-runtimes', `node:${process.execPath}`, '--skip-download', '-F']
  const withC = cookie ? ['--cookies', cookie] : []
  const tests = [
    ['default + cookies', [...withC]],
    ['default, no cookies', []],
    [`tv,web_safari,mweb${cookie ? ' + cookies' : ''}`, [...withC, '--extractor-args', 'youtube:player_client=tv,web_safari,mweb']],
    ['android_vr,tv, no cookies', ['--extractor-args', 'youtube:player_client=android_vr,tv']],
    ['ios,mweb, no cookies', ['--extractor-args', 'youtube:player_client=ios,mweb']]
  ]
  if (!cookie) tests.splice(0, 1)

  const lines = []
  for (const [name, extra] of tests) {
    const r = await exec(bin, [...base, ...extra, url], 70000)
    const n = countFormats(r.out)
    lines.push(n > 0 ? `◈ ✓ ${name}: ${n} formats` : `◈ ✕ ${name}: ${firstError(r.err) || 'no formats'}`)
  }

  const good = lines.filter((l) => l.includes('✓')).length
  await m.react?.(good ? '✓' : '✕')
  await m.reply([
    '✦ *YTDIAG*',
    '',
    `◈ yt-dlp: ${ver.out.trim() || 'n/a'}`,
    `◈ node: ${process.version}`,
    `◈ ffmpeg: ${ff.ok ? ff.out.split('\n')[0].slice(0, 40) : 'NOT FOUND'}`,
    `◈ cookies: ${cookieLine}`,
    '',
    ...lines,
    '',
    good
      ? '▷ _At least one strategy works; downloads retry them automatically._'
      : '▷ _Nothing works: this server IP is blocked by YouTube (or cookies are expired). Replace the cookies or use YTDLP_PROXY._'
  ].join('\n'))
}

handler.help = ['ytdiag']
handler.tags = ['owner']
handler.command = ['ytdiag']
handler.owner = true
handler.description = 'Owner: diagnose YouTube download failures'

export default handler
