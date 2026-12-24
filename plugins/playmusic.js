import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import logger from '../lib/print.js'
import { ensureYtDlp } from '../lib/installer.js'
import { downloadQueue, enqueue } from '../lib/queue.js'
import { runWithLadder } from '../lib/ytladder.js'

// .playmusic <youtube link | song name>
// Live music player inside a WhatsApp call room.
// The call is always fed real files (loadAudio on a FIFO never finished on the call library).
// Seek, volume, speed and effects cut a new file with ffmpeg and swap it in with loadAudio();
// pause swaps to a silence file. Every child process and timer belongs to exactly one session
// and is released in finishSession().

const ROOT = process.cwd()
const DL_DIR = path.join(ROOT, 'tmp', 'playmusic')
const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg')
const COOKIE_FILES = [
  path.join(ROOT, 'database', 'youtube-cookies.txt'),
  path.join(ROOT, 'database', 'cookies.txt'),
  path.join(ROOT, 'cookies.txt')
]

if (!global.waMusicSessions) global.waMusicSessions = new Map()
if (!global.waMusicStarting) global.waMusicStarting = new Set()

export const cfg = {
  maxDurationSec: Number(process.env.PLAYMUSIC_MAX_SEC) || 60 * 60,
  maxQueue: Number(process.env.PLAYMUSIC_MAX_QUEUE) || 15,
  maxPerUser: Number(process.env.PLAYMUSIC_MAX_PER_USER) || 4,
  playlistMax: Number(process.env.PLAYMUSIC_PLAYLIST_MAX) || 10,
  seekStepSec: Number(process.env.PLAYMUSIC_SEEK_STEP) || 15,
  volumeStep: 0.25,
  volumeMin: 0.25,
  volumeMax: 2,
  voteSkipNeeded: Number(process.env.PLAYMUSIC_VOTES) || 3,
  sleepMaxMin: 360,
  audioBitrate: '128k',
  infoTimeoutMs: 60000,
  downloadTimeoutMs: 10 * 60000,
  joinWaitMs: Number(process.env.PLAYMUSIC_JOIN_WAIT_MS) || 10 * 60000,
  endDrainMs: Number(process.env.PLAYMUSIC_END_DRAIN_MS) || 4000,
  idleAfterEndMs: Number(process.env.PLAYMUSIC_IDLE_MS) || 2 * 60000,
  pauseCloseMs: Number(process.env.PLAYMUSIC_PAUSE_CLOSE_MS) || 30 * 60000,
  statusTickMs: Number(process.env.PLAYMUSIC_TICK_MS) || 30000,
  loadTimeoutMs: 25000,
  cutTimeoutMs: 120000,
  tempKeepMs: 5000,
  filesKeepMs: 5000,
  controlByAnyone: process.env.PLAYMUSIC_CONTROL_ANYONE === '1',
  sessions: global.waMusicSessions
}

const STATUS_EDIT_WINDOW_MS = 14 * 60 * 1000
const HISTORY_MAX = 20

// === audio effect presets ===
// rate = how fast the source plays in real time (needed for position tracking).
export const FX = {
  off: { label: 'Off', rate: 1, filter: '' },
  bass: { label: 'Bass Boost', rate: 1, filter: 'bass=g=10:f=100:w=0.6,alimiter=limit=0.9' },
  treble: { label: 'Treble Boost', rate: 1, filter: 'treble=g=7:f=4000,alimiter=limit=0.9' },
  loud: { label: 'Loudness', rate: 1, filter: 'acompressor=threshold=0.1:ratio=3,alimiter=limit=0.9' },
  nightcore: { label: 'Nightcore', rate: 1.25, filter: 'aresample=44100,asetrate=55125,aresample=44100' },
  slowed: { label: 'Slowed + Reverb', rate: 0.85, filter: 'aresample=44100,asetrate=37485,aresample=44100,aecho=0.8:0.88:60:0.35' },
  vapor: { label: 'Vaporwave', rate: 0.8, filter: 'aresample=44100,asetrate=35280,aresample=44100' },
  '8d': { label: '8D Audio', rate: 1, filter: 'apulsator=hz=0.125' },
  karaoke: { label: 'Vocal Reduce', rate: 1, filter: 'pan=stereo|c0=c0-c1|c1=c1-c0' }
}
const FX_ALIASES = {
  bassboost: 'bass', nc: 'nightcore', reverb: 'slowed', slow: 'slowed', vaporwave: 'vapor',
  none: 'off', normal: 'off', vocal: 'karaoke', '8': '8d', loudness: 'loud'
}

// === small helpers ===
const errText = (err) => String((err && err.message) || err || 'unknown error')
const unref = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t }
const cleanName = (v) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30)

const okMsg = (t) => '〘 ✓ 〙 ' + t
const badMsg = (t) => '〘 ✕ 〙 ' + t
const warnMsg = (t) => '〘 ⚠ 〙 ' + t
const busyMsg = (t) => '〘 ⏳ 〙 ' + t
const infoMsg = (t) => '〘 ◈ 〙 ' + t

const withTimeout = (promise, ms, label) =>
  new Promise((resolve, reject) => {
    const timer = unref(setTimeout(() => reject(new Error(label + ' timed out after ' + ms + ' ms')), ms))
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) }
    )
  })

export const fmtTime = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const mi = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? h + ':' + String(mi).padStart(2, '0') + ':' + r : mi + ':' + r
}

export const progressBar = (pos, dur, size) => {
  const n = size || 14
  if (!dur) return '▱'.repeat(n)
  const filled = Math.min(n, Math.max(0, Math.round((pos / dur) * n)))
  return '▰'.repeat(filled) + '▱'.repeat(n - filled)
}

// "90", "1:30", "1:02:03" -> { absolute: seconds }. "+30" / "-15" -> { relative: n }
export const parseSeek = (raw) => {
  const text = String(raw || '').trim()
  if (!text) return null
  const rel = /^([+-])\s*(\d+)(?:s)?$/i.exec(text)
  if (rel) return { relative: (rel[1] === '-' ? -1 : 1) * Number(rel[2]) }
  if (!/^\d+(?::\d{1,2}){0,2}$/.test(text)) return null
  const parts = text.split(':').map(Number)
  const seconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts.length === 2 ? parts[0] * 60 + parts[1]
    : parts[0]
  return { absolute: seconds }
}

const getArgs = (ctx) => {
  if (Array.isArray(ctx.args)) return ctx.args.map(String)
  const parts = String(ctx.text || '').trim().split(/\s+/).filter(Boolean)
  const first = (parts[0] || '').replace(/^[^a-zA-Z0-9]+/, '').toLowerCase()
  if (first === 'playmusic' || first === 'pmusic') parts.shift()
  return parts
}

// === yt-dlp ===
const run = (file, args, opts) =>
  new Promise((resolve, reject) => {
    const timeout = (opts && opts.timeout) || 60000
    execFile(file, args, { timeout: timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '')
        return reject(err)
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
  })

const ytBaseArgs = (allowPlaylist) => {
  const args = ['--no-warnings', '--no-cache-dir', '--socket-timeout', '20', '--retries', '3']
  if (!allowPlaylist) args.push('--no-playlist')
  const cookies = COOKIE_FILES.find((f) => fs.existsSync(f))
  if (cookies) args.push('--cookies', cookies)
  return args
}

// Recent YouTube needs a JS runtime for signature solving; retry without the flag on old builds.
const ytRunOnce = async (bin, args, opts) => {
  try {
    return await run(bin, ['--js-runtimes', 'node:' + process.execPath].concat(args), opts)
  } catch (err) {
    if (/no such option|unrecognized arguments/i.test(String((err && err.stderr) || (err && err.message)))) return run(bin, args, opts)
    throw err
  }
}
// If YouTube blocks the formats (datacenter IPs), retry with other clients / without cookies / looser format.
const ytRun = (bin, args, opts) => runWithLadder((a) => ytRunOnce(bin, a, opts), args, { looseFormat: 'ba*/b' })

const getYtDlp = async () => {
  const bin = await ensureYtDlp()
  if (!bin) throw new Error('yt-dlp is not available on this server.')
  return bin
}

const friendlyYtError = (err) => {
  const text = String((err && err.stderr) || (err && err.message) || err)
  if (/sign in|not a bot|cookies/i.test(text)) return 'YouTube asked this server to verify it is not a bot. Add a cookies.txt file to the database folder.'
  if (/Requested format is not available|Only images are available/i.test(text)) return 'YouTube refused to give this server a stream (all fallbacks failed). Refresh database/youtube-cookies.txt or try again later.'
  if (/private|unavailable|removed|not available/i.test(text)) return 'This video is unavailable.'
  const lines = text.split('\n')
  const line = lines.slice().reverse().find((l) => /ERROR/i.test(l)) || lines[lines.length - 1] || text
  return line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/i, '').trim().slice(0, 200) || 'Unknown error.'
}

const makeTrack = (info, fallbackUrl) => ({
  id: String(info.id || crypto.randomBytes(4).toString('hex')),
  title: String(info.title || 'Unknown title').slice(0, 120),
  uploader: String(info.uploader || info.channel || '').slice(0, 60),
  duration: Number(info.duration) || 0,
  url: info.webpage_url || info.original_url || fallbackUrl || '',
  thumbnail: info.thumbnail || '',
  file: null,
  filePromise: null,
  by: '',
  byName: ''
})

export const resolveTrack = async (query) => {
  const bin = await getYtDlp()
  const isUrl = /^https?:\/\//i.test(query)
  const target = isUrl ? query : 'ytsearch1:' + query
  const out = await ytRun(bin, ytBaseArgs(false).concat(['--dump-single-json', '--no-download', target]), { timeout: cfg.infoTimeoutMs })
  const json = JSON.parse(out.stdout)
  const info = Array.isArray(json.entries) ? json.entries.find(Boolean) : json
  if (!info) throw new Error('No results found.')
  const track = makeTrack(info, isUrl ? query : '')
  if (!track.url) throw new Error('Could not resolve a playable link.')
  if (track.duration && track.duration > cfg.maxDurationSec) {
    throw new Error('Too long (' + fmtTime(track.duration) + '). Limit is ' + fmtTime(cfg.maxDurationSec) + '.')
  }
  return track
}

export const resolvePlaylist = async (url) => {
  if (!/^https?:\/\//i.test(url)) throw new Error('Send a playlist link.')
  const bin = await getYtDlp()
  const out = await ytRun(
    bin,
    ytBaseArgs(true).concat(['--flat-playlist', '--dump-single-json', '--playlist-end', String(cfg.playlistMax), url]),
    { timeout: cfg.infoTimeoutMs }
  )
  const json = JSON.parse(out.stdout)
  const entries = Array.isArray(json.entries) ? json.entries.filter(Boolean) : []
  const tracks = []
  for (const e of entries) {
    const dur = Number(e.duration) || 0
    if (dur && dur > cfg.maxDurationSec) continue
    let link = e.url || e.webpage_url || ''
    if (!/^https?:\/\//i.test(link)) link = e.id ? 'https://www.youtube.com/watch?v=' + e.id : ''
    if (!link) continue
    tracks.push(makeTrack({ id: e.id, title: e.title, uploader: e.uploader || e.channel, duration: dur, webpage_url: link }, link))
  }
  if (!tracks.length) throw new Error('This playlist has no playable entries.')
  return { title: String(json.title || 'Playlist').slice(0, 80), tracks: tracks }
}

const probeDuration = (file) =>
  new Promise((resolve) => {
    execFile(FFMPEG, ['-hide_banner', '-nostdin', '-i', file], { timeout: 20000 }, (err, stdout, stderr) => {
      const mm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr || ''))
      resolve(mm ? Number(mm[1]) * 3600 + Number(mm[2]) * 60 + Number(mm[3]) : 0)
    })
  })

const removeTrackFile = (track) => {
  const file = track && track.file
  if (!file) return
  track.file = null
  track.filePromise = null
  fs.rm(file, { force: true }, () => {})
}

const downloadAudio = async (track) => {
  const bin = await getYtDlp()
  fs.mkdirSync(DL_DIR, { recursive: true })
  const out = path.join(DL_DIR, crypto.randomBytes(5).toString('hex') + '.%(ext)s')
  const res = await ytRun(
    bin,
    ytBaseArgs(false).concat(['-f', 'bestaudio[ext=m4a]/bestaudio/best', '-o', out, '--print', 'after_move:filepath', track.url]),
    { timeout: cfg.downloadTimeoutMs }
  )
  const file = res.stdout.trim().split('\n').filter(Boolean).pop()
  if (!file || !fs.existsSync(file)) throw new Error('Download finished but the audio file was not found.')
  track.file = file
  if (!track.duration) {
    // Playlist entries and some sites do not report a length; without it the track end is never detected.
    track.duration = await probeDuration(file)
    if (track.duration > cfg.maxDurationSec) {
      const len = track.duration
      removeTrackFile(track)
      throw new Error('Too long (' + fmtTime(len) + '). Limit is ' + fmtTime(cfg.maxDurationSec) + '.')
    }
  }
  return file
}

// Downloads go through the shared queue. The promise is cached so a queued track that was
// prefetched is usually ready when its turn comes.
const ensureFile = (track, onWait) => {
  if (track.file && fs.existsSync(track.file)) return Promise.resolve(track.file)
  if (!track.filePromise) {
    track.filePromise = enqueue(downloadQueue, () => downloadAudio(track), { onWait: onWait })
    track.filePromise.catch(() => { track.filePromise = null })
  }
  return track.filePromise
}

const prefetchNext = (session) => {
  const next = session.queue[0]
  if (next) ensureFile(next).catch(() => {})
}

// === ffmpeg helpers ===
const trackProc = (session, proc) => {
  if (session) session.procs.add(proc)
  const drop = () => { if (session) session.procs.delete(proc) }
  proc.once('close', drop)
  proc.once('error', drop)
  return proc
}

const killProcs = (session) => {
  for (const proc of session.procs) { try { proc.kill('SIGKILL') } catch (err) {} }
  session.procs.clear()
}

const runFfmpeg = (session, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'].concat(args), {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    })
    trackProc(session, proc)
    let err = ''
    proc.stderr.on('data', (d) => { if (err.length < 2000) err += d })
    const timer = unref(setTimeout(() => { try { proc.kill('SIGKILL') } catch (e) {} }, timeoutMs))
    proc.once('error', (e) => {
      clearTimeout(timer)
      reject(e.code === 'ENOENT' ? new Error('ffmpeg is not installed on this server.') : e)
    })
    proc.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(err.trim().split('\n').pop() || 'ffmpeg exited with code ' + code))
    })
  })

const randomId = () => crypto.randomBytes(5).toString('hex')

let silencePromise = null
const silenceFile = (session) => {
  const file = path.join(DL_DIR, 'silence-1h.m4a')
  try {
    if (fs.statSync(file).size > 10000) return Promise.resolve(file)
  } catch (err) {}
  if (!silencePromise) {
    const p = (async () => {
      fs.mkdirSync(DL_DIR, { recursive: true })
      const part = path.join(DL_DIR, 'silence-' + randomId() + '.m4a')
      await runFfmpeg(session, ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '3600', '-c:a', 'aac', '-b:a', '16k', part], cfg.cutTimeoutMs)
      fs.renameSync(part, file)
      return file
    })()
    silencePromise = p
    const clear = () => { if (silencePromise === p) silencePromise = null }
    p.then(clear, clear)
  }
  return silencePromise
}

// Works on a session or on a pending settings object ({ fx, tempo, volume }).
const rateOf = (st) => (FX[st.fx] || FX.off).rate * st.tempo

const buildFilter = (st) => {
  const parts = []
  const fx = FX[st.fx] || FX.off
  if (fx.filter) parts.push(fx.filter)
  if (st.tempo !== 1) parts.push('atempo=' + st.tempo)
  if (st.volume !== 1) parts.push('volume=' + st.volume)
  if (st.volume > 1) parts.push('alimiter=limit=0.95')
  return parts.join(',')
}

const settingsOf = (session, patch) =>
  Object.assign({ fx: session.fx, tempo: session.tempo, volume: session.volume }, patch || {})

// The file the call should play for "this track from fromSec with these settings".
const cutSource = async (session, fromSec, st) => {
  const src = session.track.file
  if (!src || !fs.existsSync(src)) throw new Error('The audio file is missing.')
  const filter = buildFilter(st)
  if (fromSec < 0.5 && !filter) return { file: src, temp: false }
  fs.mkdirSync(DL_DIR, { recursive: true })
  const copy = !filter
  const ext = copy ? (path.extname(src) || '.m4a') : '.m4a'
  const out = path.join(DL_DIR, 'seg-' + randomId() + ext)
  const args = ['-ss', String(Math.max(0, fromSec)), '-i', src, '-vn', '-sn', '-dn']
  if (copy) args.push('-c:a', 'copy')
  else args.push('-af', filter, '-c:a', 'aac', '-b:a', cfg.audioBitrate)
  args.push(out)
  await runFfmpeg(session, args, cfg.cutTimeoutMs)
  return { file: out, temp: true }
}

const dropSource = (source) => {
  if (source && source.temp) fs.rm(source.file, { force: true }, () => {})
}

// Temp files are deleted a little after the swap (the call may still be reading the old one);
// anything still pending is removed by finishSession().
const retireSource = (session, source) => {
  if (!source || !source.temp) return
  session.garbage.add(source.file)
  const timer = setTimeout(() => {
    session.timers.delete(timer)
    session.garbage.delete(source.file)
    fs.rm(source.file, { force: true }, () => {})
  }, cfg.tempKeepMs)
  unref(timer)
  session.timers.add(timer)
}

// === session state ===
export const currentPosition = (session) => {
  let pos = session.positionSec
  if (session.connected && !session.paused && session.phase === 'playing' && session.lastStartTs) {
    pos += ((Date.now() - session.lastStartTs) / 1000) * rateOf(session)
  }
  const dur = session.track ? session.track.duration : 0
  return dur ? Math.min(pos, dur) : pos
}

const phaseLabel = (session) => {
  switch (session.phase) {
    case 'calling': return 'Waiting for someone to join'
    case 'playing': return session.paused ? 'Paused' : 'Playing'
    case 'loading': return 'Loading next track'
    case 'ended': return 'Finished'
    case 'closed': return 'Closed' + (session.endReason ? ' (' + session.endReason + ')' : '')
    default: return session.phase
  }
}

const phaseMark = (session) => {
  if (session.phase === 'closed') return '✕'
  if (session.phase === 'ended') return '✓'
  if (session.phase === 'calling' || session.phase === 'loading') return '⏳'
  return '◈'
}

const speedLabel = (session) => String(Math.round(session.tempo * 100) / 100) + 'x'

const statusText = (session) => {
  const t = session.track
  const pos = currentPosition(session)
  const L = []
  L.push('⌘ *𝗠𝗨𝗦𝗜𝗖 𝗣𝗟𝗔𝗬𝗘𝗥* ⌘')
  L.push('')
  L.push('〘 ' + phaseMark(session) + ' 〙 *' + phaseLabel(session) + '*')
  L.push('')
  L.push('✦ *𝗧𝗥𝗔𝗖𝗞*')
  L.push('> ✦ *Title:* ' + t.title)
  if (t.uploader) L.push('> ✦ *Artist:* ' + t.uploader)
  L.push('> ◈ *Time:* ' + fmtTime(pos) + ' / ' + (t.duration ? fmtTime(t.duration) : '--:--'))
  L.push('> ◈ *Progress:* ' + progressBar(pos, t.duration))
  if (t.byName) L.push('> ◈ *Requested by:* ' + t.byName)
  L.push('')
  L.push('✦ *𝗣𝗟𝗔𝗬𝗘𝗥*')
  L.push('> ◈ *Volume:* ' + Math.round(session.volume * 100) + '%')
  L.push('> ◈ *Speed:* ' + speedLabel(session))
  L.push('> ◈ *Effect:* ' + (FX[session.fx] || FX.off).label)
  L.push('> ◈ *Loop:* ' + (session.loop ? 'On' : 'Off'))
  L.push('> ◈ *Queue:* ' + session.queue.length + ' waiting')
  if (session.queue.length) L.push('> ◈ *Up next:* ' + session.queue[0].title)
  if (session.sleepAt) L.push('> ◈ *Sleep:* ' + Math.max(1, Math.ceil((session.sleepAt - Date.now()) / 60000)) + ' min left')
  if (session.phase !== 'closed' && session.link) {
    L.push('')
    L.push('▷ _Join: ' + session.link.replace(/^https?:\/\//i, '') + '_')
  }
  return L.join('\n')
}

const notify = (session, text) => {
  session.conn.sendMessage(session.chat, { text: text }).catch(() => {})
}

const postStatus = async (session) => {
  const sent = await session.conn.sendMessage(session.chat, { text: statusText(session) })
  if (sent && sent.key) {
    session.statusKey = sent.key
    session.statusSentAt = Date.now()
  }
}

// WhatsApp only allows editing a message for about 15 minutes, so the card is re-posted once
// before that window closes instead of failing on every tick.
const editStatus = async (session) => {
  if (!session.statusKey) return
  if (Date.now() - session.statusSentAt > STATUS_EDIT_WINDOW_MS) {
    if (session.phase === 'closed') return
    try { await postStatus(session) } catch (err) {}
    return
  }
  try {
    await session.conn.sendMessage(session.chat, { text: statusText(session), edit: session.statusKey })
  } catch (err) {
    try { await postStatus(session) } catch (err2) {}
  }
}

const refreshStatus = (session) => {
  session.editChain = session.editChain.then(() => editStatus(session)).catch(() => {})
  return session.editChain
}

// Serialises every mutation (seek, pause, skip...) so rapid button taps cannot interleave.
const withLock = async (session, task) => {
  while (session.lock) await session.lock.catch(() => {})
  const job = (async () => task())()
  session.lock = job
  try {
    return await job
  } finally {
    if (session.lock === job) session.lock = null
  }
}

const clearEndTimer = (session) => {
  clearTimeout(session.endTimer)
  session.endTimer = null
}

const armEndTimer = (session) => {
  clearEndTimer(session)
  const dur = session.track ? session.track.duration : 0
  if (!dur || !session.connected || session.paused || session.phase !== 'playing') return
  const remaining = Math.max(0, (dur - currentPosition(session)) / rateOf(session))
  session.endTimer = unref(setTimeout(() => {
    onTrackEnd(session).catch((err) => logger.warn('[playmusic] end handler: ' + errText(err)))
  }, remaining * 1000 + cfg.endDrainMs))
}

const startTicker = (session) => {
  clearInterval(session.tickTimer)
  if (!cfg.statusTickMs) return
  session.tickTimer = unref(setInterval(() => {
    if (session.closed || session.paused || session.phase !== 'playing') return
    refreshStatus(session)
  }, cfg.statusTickMs))
}

// Replace what the call is playing. kind is 'music' (this track from fromSec) or 'silence'.
// The new file is fully prepared before the swap, so the call never reads an unfinished source.
const switchSource = async (session, kind, fromSec, st) => {
  const source = kind === 'silence'
    ? { file: await silenceFile(session), temp: false }
    : await cutSource(session, fromSec || 0, st || settingsOf(session))
  if (session.closed) { dropSource(source); throw new Error('The session ended during the switch.') }
  try {
    await withTimeout(session.coordinator.loadAudio(session.callId, source.file), cfg.loadTimeoutMs, 'loadAudio')
  } catch (err) {
    dropSource(source)
    throw new Error('Failed to switch the audio source: ' + errText(err))
  }
  if (session.closed) { dropSource(source); throw new Error('The session ended during the switch.') }
  const previous = session.source
  session.source = source
  retireSource(session, previous)
}

// startMusicRaw must run inside withLock. Settings are committed only after the swap succeeded.
const startMusicRaw = async (session, fromSec, st) => {
  if (session.closed) return
  clearEndTimer(session)
  const next = st || settingsOf(session)
  await switchSource(session, 'music', fromSec, next)
  session.fx = next.fx
  session.tempo = next.tempo
  session.volume = next.volume
  session.positionSec = fromSec
  session.lastStartTs = Date.now()
  session.paused = false
  session.phase = session.connected ? 'playing' : 'calling'
  clearTimeout(session.pauseTimer)
  clearTimeout(session.idleTimer)
  armEndTimer(session)
}

const startMusic = (session, fromSec) => withLock(session, () => startMusicRaw(session, fromSec))

const clampPos = (session, pos) => {
  const dur = session.track.duration
  const max = dur ? Math.max(0, dur - 1) : Infinity
  return Math.min(Math.max(0, pos), max)
}

const applySettings = (session, patch) =>
  withLock(session, async () => {
    const next = settingsOf(session, patch)
    if (session.paused || session.phase === 'ended') {
      session.fx = next.fx
      session.tempo = next.tempo
      session.volume = next.volume
      return
    }
    await startMusicRaw(session, clampPos(session, currentPosition(session)), next)
  })

// === playback controls ===
const needLive = (session) => {
  if (!session.connected) throw new Error('Wait until someone joins the call.')
}

export const controls = {
  async pause(session) {
    needLive(session)
    if (session.paused) return 'Already paused.'
    return withLock(session, async () => {
      const pos = currentPosition(session)
      clearEndTimer(session)
      await switchSource(session, 'silence')
      session.positionSec = pos
      session.lastStartTs = 0
      session.paused = true
      clearTimeout(session.pauseTimer)
      session.pauseTimer = unref(setTimeout(() => {
        notify(session, warnMsg('*Room closed:* paused for too long'))
        stopSession(session, 'paused too long').catch(() => {})
      }, cfg.pauseCloseMs))
      return '*Paused* at ' + fmtTime(pos)
    })
  },

  async resume(session) {
    needLive(session)
    if (!session.paused) return 'Already playing.'
    await startMusic(session, session.positionSec)
    return '*Resumed* at ' + fmtTime(session.positionSec)
  },

  async toggle(session) {
    return session.paused ? controls.resume(session) : controls.pause(session)
  },

  async seek(session, target) {
    needLive(session)
    return withLock(session, async () => {
      const base = currentPosition(session)
      const raw = target.relative !== undefined ? base + target.relative : target.absolute
      const pos = clampPos(session, raw)
      if (session.paused) {
        session.positionSec = pos
        return '*Position set* to ' + fmtTime(pos) + ' (resume to play)'
      }
      await startMusicRaw(session, pos)
      return '*' + (pos >= base ? 'Forward' : 'Back') + ':* ' + fmtTime(pos)
    })
  },

  async replay(session) {
    needLive(session)
    await startMusic(session, 0)
    return '*Replaying* from the start'
  },

  async loop(session) {
    session.loop = !session.loop
    return '*Loop:* ' + (session.loop ? 'On' : 'Off')
  },

  async shuffle(session) {
    if (session.queue.length < 2) throw new Error('Need at least 2 queued tracks to shuffle.')
    const q = session.queue
    for (let i = q.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = q[i]
      q[i] = q[j]
      q[j] = tmp
    }
    prefetchNext(session)
    return '*Queue shuffled* (' + q.length + ' tracks)'
  },

  async clear(session) {
    const n = session.queue.length
    if (!n) throw new Error('The queue is already empty.')
    for (const t of session.queue) removeTrackFile(t)
    session.queue = []
    return '*Queue cleared* (' + n + ' removed)'
  },

  async remove(session, n) {
    if (!n || n < 1 || n > session.queue.length) throw new Error('Pick a queue number from 1 to ' + session.queue.length + '.')
    const gone = session.queue.splice(n - 1, 1)[0]
    removeTrackFile(gone)
    prefetchNext(session)
    return '*Removed:* ' + gone.title
  },

  async jump(session, n) {
    needLive(session)
    if (!session.queue.length) throw new Error('The queue is empty.')
    if (!n || n < 1 || n > session.queue.length) throw new Error('Pick a queue number from 1 to ' + session.queue.length + '.')
    const target = session.queue.splice(n - 1, 1)[0]
    session.queue.unshift(target)
    await withLock(session, () => advance(session, { force: true }))
    return '*Jumped* to #' + n
  },

  async volume(session, spec) {
    let next
    if (spec.set !== undefined) next = spec.set / 100
    else next = session.volume + spec.step * cfg.volumeStep
    next = Math.round(next * 100) / 100
    if (next < cfg.volumeMin || next > cfg.volumeMax) {
      const lo = Math.round(cfg.volumeMin * 100)
      const hi = Math.round(cfg.volumeMax * 100)
      if (spec.set !== undefined) throw new Error('Volume must be between ' + lo + ' and ' + hi + '.')
      return 'Volume is already at the ' + (spec.step > 0 ? 'maximum' : 'minimum') + ' (' + Math.round(session.volume * 100) + '%)'
    }
    await applySettings(session, { volume: next })
    return '*Volume:* ' + Math.round(next * 100) + '%'
  },

  async speed(session, raw) {
    const v = Math.round(Number(String(raw || '').replace(/x$/i, '')) * 100) / 100
    if (!v || v < 0.5 || v > 2) throw new Error('Speed must be between 0.5 and 2.')
    await applySettings(session, { tempo: v })
    return '*Speed:* ' + v + 'x'
  },

  async fx(session, name) {
    let key = String(name || '').toLowerCase()
    if (FX_ALIASES[key]) key = FX_ALIASES[key]
    if (!FX[key]) throw new Error('Unknown effect. Send the command without a name to see the list.')
    await applySettings(session, { fx: key })
    return '*Effect:* ' + FX[key].label
  },

  async sleep(session, arg) {
    const a = String(arg || '').toLowerCase()
    if (a === 'off' || a === 'cancel' || a === '0') {
      clearTimeout(session.sleepTimer)
      session.sleepTimer = null
      session.sleepAt = 0
      return '*Sleep timer cancelled*'
    }
    const min = parseInt(a, 10)
    if (!min || min < 1 || min > cfg.sleepMaxMin) throw new Error('Use a number of minutes from 1 to ' + cfg.sleepMaxMin + ', or off.')
    clearTimeout(session.sleepTimer)
    session.sleepAt = Date.now() + min * 60000
    session.sleepTimer = unref(setTimeout(() => {
      notify(session, infoMsg('*Sleep timer finished*\n▷ _Good night. The call room is closing._'))
      stopSession(session, 'sleep timer').catch(() => {})
    }, min * 60000))
    return '*Sleep timer:* the room closes in ' + min + ' min'
  },

  async skip(session) {
    needLive(session)
    if (!session.queue.length) {
      if (session.loop) {
        await startMusic(session, 0)
        return '*Skipped* (loop restarts the track)'
      }
      await stopSession(session, 'skipped last track')
      return '*No more tracks*, the call ended'
    }
    await withLock(session, () => advance(session, { force: true }))
    return '*Skipped*'
  },

  async prev(session) {
    needLive(session)
    if (currentPosition(session) > 5 || !session.history.length) {
      await startMusic(session, 0)
      return '*Restarted* the current track'
    }
    await withLock(session, () => advance(session, { force: true, back: true }))
    return '*Previous track*'
  },

  async vote(session, voter) {
    needLive(session)
    session.votes.add(voter)
    const needed = cfg.voteSkipNeeded
    if (session.votes.size >= needed) {
      session.votes.clear()
      await controls.skip(session)
      return '*Vote passed*, track skipped'
    }
    return '*Skip vote:* ' + session.votes.size + ' of ' + needed
  }
}

// Move to the next queued track (or the previous one with back:true), or finish when empty.
const advance = async (session, opts) => {
  const force = !!(opts && opts.force)
  const back = !!(opts && opts.back)
  if (session.closed) return
  if (session.loop && !force) {
    try { return await startMusicRaw(session, 0) } catch (err) {
      if (session.closed) return
      notify(session, badMsg('*Loop failed:* ' + errText(err)))
      return advance(session, { force: true })
    }
  }
  const next = back ? session.history[session.history.length - 1] : session.queue.shift()
  if (!next) {
    clearEndTimer(session)
    session.phase = 'ended'
    session.positionSec = session.track.duration || 0
    session.lastStartTs = 0
    refreshStatus(session)
    clearTimeout(session.idleTimer)
    session.idleTimer = unref(setTimeout(() => {
      notify(session, infoMsg('*Nothing is playing*, so the call was closed\n▷ _Send .playmusic <song> to start again_'))
      stopSession(session, 'idle').catch(() => {})
    }, cfg.idleAfterEndMs))
    return
  }
  clearTimeout(session.idleTimer)
  clearEndTimer(session)
  const previous = session.track
  session.phase = 'loading'
  refreshStatus(session)
  try {
    await ensureFile(next)
  } catch (err) {
    notify(session, badMsg('*Could not load:* ' + next.title + '\n> ◈ *Reason:* ' + friendlyYtError(err)))
    if (back) session.history.pop()
    return advance(session, { force: true })
  }
  if (session.closed) return removeTrackFile(next)

  if (back) {
    session.history.pop()
    session.queue.unshift(previous)
  } else {
    session.history.push(previous)
    if (session.history.length > HISTORY_MAX) {
      const old = session.history.shift()
      if (old !== next && session.queue.indexOf(old) < 0) removeTrackFile(old)
    }
  }
  session.track = next
  session.paused = false
  session.votes.clear()
  try {
    await startMusicRaw(session, 0)
  } catch (err) {
    if (session.closed) return
    notify(session, badMsg('*Playback failed:* ' + next.title + '\n> ◈ *Reason:* ' + errText(err)))
    return advance(session, { force: true })
  }
  unref(setTimeout(() => {
    if (session.track !== previous && session.queue.indexOf(previous) < 0) removeTrackFile(previous)
  }, cfg.filesKeepMs))
  notify(session, infoMsg('*Now playing:* ' + next.title))
  refreshStatus(session)
  prefetchNext(session)
}

async function onTrackEnd(session) {
  if (session.closed || session.paused || session.phase !== 'playing') return
  return withLock(session, () => advance(session))
}

// === finish / stop ===
function finishSession(session, reason) {
  if (cfg.sessions.get(session.chat) !== session) return
  cfg.sessions.delete(session.chat)
  session.closed = true
  session.phase = 'closed'
  session.endReason = session.endReason || String(reason || 'ended')
  clearTimeout(session.waitTimer)
  clearTimeout(session.idleTimer)
  clearTimeout(session.pauseTimer)
  clearTimeout(session.sleepTimer)
  clearInterval(session.tickTimer)
  clearEndTimer(session)
  for (const timer of session.timers) clearTimeout(timer)
  session.timers.clear()
  killProcs(session)
  for (const pair of session.listeners) session.coordinator.off(pair[0], pair[1])
  session.listeners = []
  refreshStatus(session)
  for (const file of session.garbage) fs.rm(file, { force: true }, () => {})
  session.garbage.clear()
  dropSource(session.source)
  session.source = null
  const leftovers = [session.track].concat(session.queue, session.history)
  for (const t of leftovers) removeTrackFile(t)
  session.queue = []
  session.history = []
}

async function stopSession(session, reason) {
  if (session.closed) return
  session.endReason = reason
  await session.coordinator.endCall(session.callId).catch(() => {})
  finishSession(session, reason)
}

// === call events ===
const bindCallEvents = (session, prefix) => {
  const coordinator = session.coordinator
  const callId = session.callId
  const on = (event, listener) => {
    coordinator.on(event, listener)
    session.listeners.push([event, listener])
  }

  on('call_state', (info) => {
    if (!info || info.callId !== callId || session.closed) return
    if (info.isActive && !session.connected) {
      session.connected = true
      session.phase = 'playing'
      session.positionSec = 0
      session.lastStartTs = Date.now() // the real clock starts now, not when the track was pre-buffered
      clearTimeout(session.waitTimer)
      armEndTimer(session)
      startTicker(session)
      refreshStatus(session)
      sendPanel(session, prefix).catch(() => {})
    }
  })
  on('call_ended', (info) => {
    if (info && info.callId === callId) {
      finishSession(session, (info.stateData && info.stateData.endReason) || 'call ended')
    }
  })
  on('call_error', (err) => {
    if (session.closed || (err && err.callId && err.callId !== callId)) return
    notify(session, warnMsg('*Call error:* ' + ((err && err.message) || err)))
  })
}

// === remote control panel ===
const cid = (prefix, action, arg) => prefix + 'playmusic ctl ' + action + (arg ? ' ' + arg : '')

const panelPayload = (session, prefix) => {
  const row = (title, description, action, arg) => ({ title: title, description: description, id: cid(prefix, action, arg) })
  return {
    text: '⌘ *𝗠𝗨𝗦𝗜𝗖 𝗥𝗘𝗠𝗢𝗧𝗘* ⌘\n\n> ✦ *Track:* ' + session.track.title + '\n\n▷ _Tap a button to control the call_',
    footer: 'Saziki Music Player',
    nativeFlow: [
      { text: '⏯ Pause / Resume', id: cid(prefix, 'toggle') },
      { text: '⏪ -' + cfg.seekStepSec + 's', id: cid(prefix, 'rew') },
      { text: '⏩ +' + cfg.seekStepSec + 's', id: cid(prefix, 'fwd') },
      {
        text: '🎛 Controls',
        sections: [{
          title: 'Playback and Sound',
          rows: [
            row('⏮ Previous', 'Go back one track', 'prev'),
            row('⏭ Skip', 'Next track in the queue', 'skip'),
            row('🔄 Replay', 'Start the track again', 'replay'),
            row('🔁 Loop on/off', 'Repeat the current track', 'loop'),
            row('🔀 Shuffle queue', 'Randomize the waiting tracks', 'shuffle'),
            row('🗳 Vote skip', 'Anyone can vote to skip', 'vote'),
            row('🔊 Volume up', '+25%', 'volup'),
            row('🔉 Volume down', '-25%', 'voldown'),
            row('📜 Queue', 'Show upcoming tracks', 'queue'),
            row('⏹ Stop', 'End the call', 'stop')
          ]
        }]
      },
      {
        text: '🎚 Effects',
        sections: [{
          title: 'Effects, Speed and Timer',
          rows: [
            row('Bass Boost', 'Heavy low end', 'fx', 'bass'),
            row('Nightcore', 'Faster and higher pitch', 'fx', 'nightcore'),
            row('Slowed + Reverb', 'Slower with an echo tail', 'fx', 'slowed'),
            row('8D Audio', 'Sound moves around your head', 'fx', '8d'),
            row('Vocal Reduce', 'Karaoke style, removes center vocals', 'fx', 'karaoke'),
            row('Effects off', 'Back to the original sound', 'fx', 'off'),
            row('Speed 0.75x', 'Slower, same pitch', 'speed', '0.75'),
            row('Speed 1.0x', 'Normal speed', 'speed', '1'),
            row('Speed 1.25x', 'Faster, same pitch', 'speed', '1.25'),
            row('Sleep 30 min', 'Close the room in 30 minutes', 'sleep', '30')
          ]
        }]
      }
    ]
  }
}

async function sendPanel(session, prefix) {
  try {
    await session.conn.sendButton(session.chat, panelPayload(session, prefix), session.quoted)
  } catch (err) {
    logger.warn('[playmusic] panel buttons failed: ' + errText(err))
    await session.conn.sendMessage(session.chat, {
      text: [
        '⌘ *𝗠𝗨𝗦𝗜𝗖 𝗥𝗘𝗠𝗢𝗧𝗘* ⌘',
        '',
        '✦ *𝗖𝗢𝗠𝗠𝗔𝗡𝗗𝗦*',
        '> ◈ ' + prefix + 'playmusic pause | resume | fwd | rew | seek 1:30',
        '> ◈ ' + prefix + 'playmusic prev | skip | replay | loop | shuffle | vote',
        '> ◈ ' + prefix + 'playmusic vol 150 | speed 1.25 | fx bass | sleep 30',
        '> ◈ ' + prefix + 'playmusic queue | jump 2 | remove 2 | clear | stop'
      ].join('\n')
    })
  }
}

// === call / room creation ===
const voipOf = async (conn) => {
  const existing = (conn && (conn.voipInstance || conn.voip)) || global.voip
  if (existing && existing.listen) return existing
  const mod = await import(new URL('../lib/voip.js', import.meta.url).href)
  const instance = (mod.getVoip && mod.getVoip()) || (conn && mod.bindVoip ? mod.bindVoip(conn) : null)
  if (!instance) throw new Error('VoIP is not initialized yet. Wait for the bot to connect and try again.')
  if (typeof instance.listen === 'function') await instance.listen()
  if (conn) conn.voipInstance = instance
  return instance
}

const anotherCallActive = (chat) => {
  for (const pair of global.waTvSessions || []) if (pair[0] !== chat) return 'a TV session'
  for (const pair of cfg.sessions) if (pair[0] !== chat) return 'another music session'
  return ''
}

async function startSession(m, ctx, trackInfo) {
  const conn = ctx.conn
  const usedPrefix = ctx.usedPrefix || '.'
  const busy = anotherCallActive(m.chat)
  if (busy) throw new Error('The bot can only host one call at a time and ' + busy + ' is running. Stop it first.')

  const voip = await voipOf(conn)
  if (voip.listen) await voip.listen()
  const coordinator = voip.coordinator
  if (!coordinator) throw new Error('The calling service is not ready yet.')

  let room = null
  let callId
  try {
    if (typeof voip.createRoom === 'function') {
      room = await voip.createRoom('silence', undefined, {
        isVideo: false,
        autoEndCall: false,
        autoDowngrade: false,
        safetyMs: cfg.joinWaitMs * 2
      })
      callId = room.callId
    } else {
      callId = await coordinator.startCall({ peerJid: m.sender, isVideo: false })
    }
  } catch (err) {
    const mod = await import(new URL('../lib/voip.js', import.meta.url).href).catch(() => null)
    throw new Error(mod && mod.formatVoipError ? mod.formatVoipError(err) : errText(err))
  }

  const session = {
    conn: conn,
    chat: m.chat,
    quoted: m.raw,
    requester: m.sender,
    coordinator: coordinator,
    callId: callId,
    link: (room && room.link) || '',
    track: trackInfo,
    queue: [],
    history: [],
    votes: new Set(),
    phase: 'calling',
    connected: false,
    closed: false,
    paused: false,
    loop: false,
    volume: 1,
    tempo: 1,
    fx: 'off',
    positionSec: 0,
    lastStartTs: 0,
    sleepAt: 0,
    source: null,
    garbage: new Set(),
    procs: new Set(),
    timers: new Set(),
    listeners: [],
    lock: null,
    editChain: Promise.resolve(),
    statusKey: null,
    statusSentAt: 0,
    waitTimer: null,
    idleTimer: null,
    endTimer: null,
    pauseTimer: null,
    sleepTimer: null,
    tickTimer: null,
    endReason: ''
  }
  if (room && typeof room.on === 'function') {
    room.on('error', (err) => { if (!session.closed) notify(session, warnMsg('*Call error:* ' + ((err && err.message) || err))) })
  }
  bindCallEvents(session, usedPrefix)
  cfg.sessions.set(m.chat, session)

  session.waitTimer = unref(setTimeout(() => {
    if (session.closed || session.connected) return
    coordinator.endCall(callId).catch(() => {})
    notify(session, warnMsg('*Nobody joined in time*, the room was closed\n▷ _Send .playmusic <song> to start again_'))
    finishSession(session, 'no listeners')
  }, cfg.joinWaitMs))

  try {
    // Load the track before anyone joins; the call starts playing it when the first person connects.
    session.source = await cutSource(session, 0, settingsOf(session))
    await withTimeout(coordinator.loadAudio(callId, session.source.file), cfg.loadTimeoutMs, 'loadAudio')
  } catch (err) {
    coordinator.endCall(callId).catch(() => {})
    finishSession(session, 'failed')
    throw new Error('Failed to start the stream: ' + errText(err))
  }
  if (session.closed) throw new Error('The room closed before it started.')

  silenceFile(session).catch(() => {}) // pre-warm so the first pause is instant

  const sent = await conn.sendMessage(m.chat, { text: statusText(session) }, m.raw && m.raw.key ? { quoted: m.raw } : {})
  session.statusKey = (sent && sent.key) || null
  session.statusSentAt = Date.now()
  return session
}

// === commands ===
const USAGE = (p) => [
  '⌘ *𝗠𝗨𝗦𝗜𝗖 𝗣𝗟𝗔𝗬𝗘𝗥* ⌘',
  '',
  '✦ *𝗣𝗟𝗔𝗬*',
  '> ✦ *Song:* ' + p + 'playmusic <youtube link | song name>',
  '> ◈ *Playlist:* ' + p + 'playmusic playlist <url>',
  '',
  '✦ *𝗖𝗢𝗡𝗧𝗥𝗢𝗟𝗦*',
  '> ◈ *Basic:* pause, resume, replay, loop, prev, skip, stop',
  '> ◈ *Seek:* fwd [sec], rew [sec], seek <1:30 | +30 | -15>',
  '> ◈ *Sound:* vol <25-200>, volup, voldown, speed <0.5-2>',
  '> ◈ *Effects:* fx <bass | nightcore | slowed | 8d | karaoke | off>',
  '> ◈ *Queue:* queue, jump <n>, remove <n>, shuffle, clear',
  '> ◈ *Extras:* vote, sleep <minutes | off>, now, panel',
  '',
  '▷ _Use ' + p + 'playmusic <action>, or tap the remote buttons_'
].join('\n')

const fxListText = (p) => {
  const L = ['⌘ *𝗔𝗨𝗗𝗜𝗢 𝗘𝗙𝗙𝗘𝗖𝗧𝗦* ⌘', '', '✦ *𝗣𝗥𝗘𝗦𝗘𝗧𝗦*']
  Object.keys(FX).forEach((k) => L.push('> ◈ *' + k + ':* ' + FX[k].label))
  L.push('')
  L.push('▷ _' + p + 'playmusic fx <name>  |  ' + p + 'playmusic speed <0.5-2>_')
  return L.join('\n')
}

const ACTIONS = {
  pause: 'pause', stop: 'stop', end: 'stop', leave: 'stop', resume: 'resume', toggle: 'toggle',
  fwd: 'fwd', ff: 'fwd', forward: 'fwd', rew: 'rew', rw: 'rew', rewind: 'rew',
  seek: 'seek', replay: 'replay', restart: 'replay', loop: 'loop', repeat: 'loop',
  skip: 'skip', next: 'skip', prev: 'prev', previous: 'prev', back: 'prev',
  volup: 'volup', voldown: 'voldown', vol: 'vol', volume: 'vol',
  speed: 'speed', fx: 'fx', effect: 'fx', sleep: 'sleep',
  shuffle: 'shuffle', clear: 'clear', remove: 'remove', rm: 'remove', jump: 'jump',
  vote: 'vote', voteskip: 'vote',
  queue: 'queue', q: 'queue', now: 'now', np: 'now', panel: 'panel', remote: 'panel',
  playlist: 'playlist', pl: 'playlist'
}

const canControl = (session, m, ctx) =>
  cfg.controlByAnyone || !!(ctx.isOwner || ctx.isAdmin || m.senderIsOwner || m.senderIsAdmin) || m.sender === session.requester

const queueText = (session) => {
  const t = session.track
  const L = []
  L.push('⌘ *𝗤𝗨𝗘𝗨𝗘* ⌘')
  L.push('')
  L.push('✦ *𝗡𝗢𝗪*')
  L.push('> ✦ *Playing:* ' + t.title + ' [' + (t.duration ? fmtTime(t.duration) : '--:--') + ']')
  L.push('')
  L.push('✦ *𝗨𝗣 𝗡𝗘𝗫𝗧*')
  if (!session.queue.length) L.push('> ◈ _The queue is empty_')
  session.queue.slice(0, 15).forEach((q, i) => {
    L.push('> ◈ *' + (i + 1) + '.* ' + q.title + ' [' + (q.duration ? fmtTime(q.duration) : '--:--') + ']')
  })
  if (session.queue.length > 15) L.push('> ◈ _+' + (session.queue.length - 15) + ' more_')
  L.push('')
  L.push('▷ _Add songs with .playmusic <song>_')
  return L.join('\n')
}

async function controlCommand(m, ctx, session, action, rest) {
  const prefix = ctx.usedPrefix || '.'
  if (action === 'queue') return m.reply(queueText(session))
  if (action === 'now') return m.reply(statusText(session))
  if (action === 'panel') return sendPanel(session, prefix)
  if (action === 'vote') {
    const res = await controls.vote(session, m.sender)
    refreshStatus(session)
    return m.reply(okMsg(res))
  }
  if (!canControl(session, m, ctx)) {
    return m.reply(warnMsg('*Controls are limited*\n> ◈ *Allowed:* the requester, group admins and the owner\n▷ _Use ' + prefix + 'playmusic vote to vote for a skip_'))
  }

  let reply
  switch (action) {
    case 'stop':
      await stopSession(session, 'stopped')
      return m.reply(okMsg('*Stopped*\n▷ _The call room is closed_'))
    case 'pause': reply = await controls.pause(session); break
    case 'resume': reply = await controls.resume(session); break
    case 'toggle': reply = await controls.toggle(session); break
    case 'replay': reply = await controls.replay(session); break
    case 'loop': reply = await controls.loop(session); break
    case 'shuffle': reply = await controls.shuffle(session); break
    case 'clear': reply = await controls.clear(session); break
    case 'skip': reply = await controls.skip(session); break
    case 'prev': reply = await controls.prev(session); break
    case 'volup': reply = await controls.volume(session, { step: 1 }); break
    case 'voldown': reply = await controls.volume(session, { step: -1 }); break
    case 'vol': {
      const n = parseInt(rest[0], 10)
      if (!n) return m.reply(warnMsg('*Usage:* ' + prefix + 'playmusic vol <25-200>'))
      reply = await controls.volume(session, { set: n })
      break
    }
    case 'speed':
      if (!rest[0]) return m.reply(warnMsg('*Usage:* ' + prefix + 'playmusic speed <0.5-2>'))
      reply = await controls.speed(session, rest[0])
      break
    case 'fx':
      reply = await controls.fx(session, rest[0])
      break
    case 'sleep':
      if (!rest[0]) return m.reply(warnMsg('*Usage:* ' + prefix + 'playmusic sleep <minutes | off>'))
      reply = await controls.sleep(session, rest[0])
      break
    case 'remove': reply = await controls.remove(session, parseInt(rest[0], 10)); break
    case 'jump': reply = await controls.jump(session, parseInt(rest[0], 10)); break
    case 'fwd':
    case 'rew': {
      const step = Math.abs(parseInt(rest[0], 10)) || cfg.seekStepSec
      reply = await controls.seek(session, { relative: action === 'fwd' ? step : -step })
      break
    }
    case 'seek': {
      const target = parseSeek(rest[0])
      if (!target) return m.reply(warnMsg('*Usage:* ' + prefix + 'playmusic seek 1:30 | +30 | -15'))
      reply = await controls.seek(session, target)
      break
    }
    default:
      return m.reply(USAGE(prefix))
  }
  refreshStatus(session)
  return m.reply(okMsg(reply))
}

const countBy = (session, sender) => session.queue.filter((t) => t.by === sender).length

async function playCommand(m, ctx, query, isPlaylist) {
  const conn = ctx.conn
  const status = await m.reply(busyMsg('*Searching:* ' + query)).catch(() => null)
  const edit = async (text) => {
    if (!status || !status.key) { await m.reply(text).catch(() => {}); return }
    try {
      await conn.sendMessage(m.chat, { text: text, edit: status.key })
    } catch (err) {
      await m.reply(text).catch(() => {})
    }
  }

  let tracks = []
  let listTitle = ''
  try {
    if (isPlaylist) {
      const pl = await resolvePlaylist(query)
      tracks = pl.tracks
      listTitle = pl.title
    } else {
      tracks = [await resolveTrack(query)]
    }
  } catch (err) {
    return edit(badMsg(friendlyYtError(err)))
  }
  const who = cleanName(m.pushName)
  for (const t of tracks) {
    t.by = m.sender
    t.byName = who
  }

  // Read the session only now: it may have been created while the search was running.
  const existing = cfg.sessions.get(m.chat)

  // A session already exists in this chat: add to its queue.
  if (existing && !existing.closed) {
    const controller = canControl(existing, m, ctx)
    let added = 0
    for (const t of tracks) {
      if (existing.queue.length >= cfg.maxQueue) break
      if (!controller && countBy(existing, m.sender) >= cfg.maxPerUser) break
      existing.queue.push(t)
      added++
    }
    if (!added) {
      return edit(warnMsg('*Queue limit reached*\n> ◈ *Max queue:* ' + cfg.maxQueue + '\n> ◈ *Per user:* ' + cfg.maxPerUser))
    }
    prefetchNext(existing)
    refreshStatus(existing)
    if (existing.phase === 'ended') await withLock(existing, () => advance(existing, { force: true }))
    const label = isPlaylist ? listTitle + ' (' + added + ' tracks)' : tracks[0].title
    return edit(okMsg('*Added to the queue*\n> ✦ *Title:* ' + label + '\n> ◈ *Position:* #' + (existing.queue.length - added + 1)))
  }

  if (global.waMusicStarting.has(m.chat)) {
    return edit(warnMsg('*A room is already being created here*\n▷ _Try again in a few seconds_'))
  }
  global.waMusicStarting.add(m.chat)
  const first = tracks.shift()
  try {
    await edit(busyMsg('*Downloading:* ' + first.title))
    await ensureFile(first, (pos) => edit(busyMsg('*Server busy:* you are #' + pos + ' in line')))
    await edit(busyMsg('*Creating the call room...*'))
    const session = await startSession(m, ctx, first)
    let queued = 0
    for (const t of tracks) {
      if (session.queue.length >= cfg.maxQueue) break
      session.queue.push(t)
      queued++
    }
    prefetchNext(session)
    let line = okMsg('*Room ready*\n> ✦ *Title:* ' + first.title)
    if (queued) line += '\n> ◈ *Queued:* ' + queued + (listTitle ? ' from ' + listTitle : '') + ' more'
    line += '\n▷ _Open the link in the status message below to join_'
    await edit(line)
    return session
  } catch (err) {
    logger.warn('[playmusic] ' + errText(err))
    removeTrackFile(first)
    return edit(badMsg(friendlyYtError(err)))
  } finally {
    global.waMusicStarting.delete(m.chat)
  }
}

let handler = async (m, ctx) => {
  const args = getArgs(ctx)
  const usedPrefix = ctx.usedPrefix || '.'
  try {
    const first = String(args[0] || '').toLowerCase()
    const session = cfg.sessions.get(m.chat)

    // Button taps arrive as ".playmusic ctl <action> [arg]"
    const isCtl = first === 'ctl'
    const word = isCtl ? String(args[1] || '').toLowerCase() : first
    const action = ACTIONS[word]
    const rest = isCtl ? args.slice(2) : args.slice(1)

    if (!args.length) {
      if (session && !session.closed) return m.reply(statusText(session))
      return m.reply(USAGE(usedPrefix))
    }

    // Words like "pause" only count as controls when the command is short, so a song title
    // that merely starts with one of these words is still searched.
    if (action && (isCtl || args.length <= 2)) {
      if (action === 'fx' && !rest[0]) return m.reply(fxListText(usedPrefix))
      if (action === 'playlist') {
        const url = rest.join(' ').trim()
        if (!url) return m.reply(warnMsg('*Usage:* ' + usedPrefix + 'playmusic playlist <url>'))
        return await playCommand(m, ctx, url, true)
      }
      if (!session || session.closed) {
        return m.reply(warnMsg('*Nothing is playing*\n▷ _Start with ' + usedPrefix + 'playmusic <song>_'))
      }
      return await controlCommand(m, ctx, session, action, rest)
    }

    const query = args.join(' ').trim()
    return await playCommand(m, ctx, query, false)
  } catch (err) {
    logger.warn('[playmusic] ' + errText(err))
    return m.reply(warnMsg(errText(err))).catch(() => {})
  }
}

handler.help = [
  'playmusic <youtube link | song name>',
  'playmusic playlist <url>',
  'playmusic pause|resume|fwd|rew|seek|replay|loop|prev|skip|stop',
  'playmusic vol|volup|voldown|speed|fx|sleep|shuffle|clear|jump|remove|vote|queue'
]
handler.tags = ['downloader']
handler.command = ['playmusic', 'pmusic']
handler.cooldown = 0 // button taps must not be rate limited

export default handler