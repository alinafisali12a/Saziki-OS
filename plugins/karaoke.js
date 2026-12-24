// plugins/karaoke.js
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { renderKaraoke, cacheInfo, clearCache } from '../lib/karaoke.js'

const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg')
const FONT = process.env.KARAOKE_FONT || 'DejaVu Sans'

function num(v, d) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : d
}

const CFG = {
  joinWaitMs: num(process.env.KARAOKE_JOIN_WAIT_MS, 10 * 60000),
  replayWindowMs: num(process.env.KARAOKE_REPLAY_WINDOW_MS, 2 * 60000),
  audioDelayMs: Number(process.env.KARAOKE_AUDIO_DELAY_MS) || 0,
  loadTimeoutMs: 25000,
  tickMs: 30000
}

if (!(global.waKaraokeSessions instanceof Map)) global.waKaraokeSessions = new Map()
const sessions = global.waKaraokeSessions

// ---------- text helpers ----------

function bold(s) {
  let o = ''
  for (const ch of String(s)) {
    const c = ch.charCodeAt(0)
    if (c >= 65 && c <= 90) o += String.fromCodePoint(0x1D5D4 + c - 65)
    else if (c >= 97 && c <= 122) o += String.fromCodePoint(0x1D5EE + c - 97)
    else if (c >= 48 && c <= 57) o += String.fromCodePoint(0x1D7EC + c - 48)
    else o += ch
  }
  return o
}
const HEAD = '⌘ *' + bold('KARAOKE STUDIO') + '* ⌘'
const HEAD_ROOM = '⌘ *' + bold('KARAOKE ROOM') + '* ⌘'
function sec(t) { return '✦ *' + bold(t) + '*' }
function okMsg(t) { return '〘 ✓ 〙 *' + t + '*' }
function errMsg(t) { return '〘 ✕ 〙 *' + t + '*' }
function warnMsg(t) { return '〘 ⚠ 〙 *' + t + '*' }
function hint(t) { return '▷ _' + t + '_' }
function fmtSize(n) {
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1048576).toFixed(1) + ' MB'
}
function fmtDur(s) {
  s = Math.max(0, Math.round(s))
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}
function bar(frac, len) {
  const f = Math.max(0, Math.min(1, frac))
  const n = Math.round(f * len)
  return '▰'.repeat(n) + '▱'.repeat(len - n)
}
function errText(e) { return String((e && e.message) || e || 'Unknown error') }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }
function skipQuota(m, ctx) {
  if (m) m.skipLimit = true
  if (ctx && typeof ctx.skipLimit === 'function') ctx.skipLimit()
}

function withTimeout(promise, ms, label) {
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(function () { reject(new Error(label + ' timed out after ' + ms + ' ms')) }, ms)
    if (timer.unref) timer.unref()
    promise.then(
      function (v) { clearTimeout(timer); resolve(v) },
      function (e) { clearTimeout(timer); reject(e) }
    )
  })
}

function helpText(p) {
  return [
    HEAD, '',
    sec('RENDER'),
    '> ✦ *' + p + 'karaoke artist - title* - video sent to the chat',
    '',
    sec('LIVE ROOM'),
    '> ✦ *' + p + 'karaoke call artist - title* - video call room, join by link',
    '> ◈ *' + p + 'karaoke replay* - play the song again in the room',
    '> ◈ *' + p + 'karaoke stop* - close the room',
    '> ◈ *' + p + 'karaoke status* - room card',
    '',
    sec('OPTIONS'),
    '> ◈ *offset:+0.4* - lyrics later (use a minus sign for earlier)',
    '> ◈ *q:360* / *q:480* / *q:720* - video quality (default 480)',
    '',
    sec('OTHER'),
    '> ◈ *' + p + 'karaoke cache* - cached renders',
    '> ◈ *' + p + 'karaoke clear* - owner only',
    '',
    hint('Example: ' + p + 'karaoke call Mashrou Leila - Lil Watan')
  ].join('\n')
}

// ---------- VoIP access (same lookup as tv.js) ----------

async function getVoipInstance(conn) {
  const existing = (conn && (conn.voipInstance || conn.voip)) || global.voip
  if (existing && existing.listen) return existing
  const mod = await import(new URL('../lib/voip.js', import.meta.url).href)
  let inst = typeof mod.getVoip === 'function' ? mod.getVoip() : null
  if (!inst && conn && typeof mod.bindVoip === 'function') inst = mod.bindVoip(conn)
  if (!inst) throw new Error('VoIP engine is not initialized yet')
  if (conn) conn.voipInstance = inst
  return inst
}

function otherCallActive() {
  const maps = [global.waTvSessions, global.waMusicSessions]
  for (let i = 0; i < maps.length; i++) {
    const mp = maps[i]
    if (!(mp instanceof Map)) continue
    for (const s of mp.values()) {
      if (s && !s.closed) return true
    }
  }
  return false
}

function videoConfigOf(height) {
  return { width: Math.round((height * 16) / 9 / 2) * 2, height: height, frameRate: 30 }
}

// ---------- FIFO pipes (same pattern as tv.js) ----------

function openFifoPipe() {
  const fifo = path.join(os.tmpdir(), 'karaoke-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.fifo')
  const made = spawnSync('mkfifo', [fifo], { stdio: 'ignore' })
  if (made.status !== 0) throw new Error('mkfifo is not available on this server')
  const holder = fs.openSync(fifo, 'r+')
  return { fifo: fifo, holder: holder, source: fifo, writer: null }
}

function killWriter(pipe) {
  const proc = pipe && pipe.writer
  if (!proc) return
  pipe.writer = null
  try { proc.kill('SIGKILL') } catch (e) {}
}

function closePipe(pipe) {
  if (!pipe) return
  killWriter(pipe)
  try { fs.closeSync(pipe.holder) } catch (e) {}
  fs.rm(pipe.fifo, { force: true }, function () {})
}

function fontOption() {
  const fdir = process.env.KARAOKE_FONTS_DIR || path.join(process.cwd(), 'assets', 'fonts')
  if (/^[A-Za-z0-9_\/.\-]+$/.test(fdir) && fs.existsSync(fdir)) return ':fontsdir=' + fdir
  return ''
}

function assEsc(t) {
  return String(t).replace(/[\\{}]/g, '').replace(/\r?\n/g, ' ')
}

function idleAssText(W, H, title, artist) {
  const cx = Math.round(W / 2)
  const fsBig = Math.round(H * 0.085)
  const fsDim = Math.round(H * 0.05)
  const fsTitle = title.length > 28 ? Math.round(fsBig * 0.7) : fsBig
  const end = '9:59:59.00'
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: ' + W,
    'PlayResY: ' + H,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Big,' + FONT + ',' + fsTitle + ',&H0035E6A3,&H0035E6A3,&H00120D0B,&H00000000,1,0,0,0,100,100,0,0,1,2,0,5,40,40,0,1',
    'Style: Dim,' + FONT + ',' + fsDim + ',&H00AFA39C,&H00AFA39C,&H00120D0B,&H00000000,0,0,0,0,100,100,0,0,1,1,0,5,40,40,0,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:00.00,' + end + ',Dim,,0,0,0,,{\\an5\\pos(' + cx + ',' + Math.round(H * 0.26) + ')}KARAOKE ROOM',
    'Dialogue: 0,0:00:00.00,' + end + ',Big,,0,0,0,,{\\an5\\pos(' + cx + ',' + Math.round(H * 0.42) + ')}' + assEsc(title),
    'Dialogue: 0,0:00:00.00,' + end + ',Dim,,0,0,0,,{\\an5\\pos(' + cx + ',' + Math.round(H * 0.56) + ')}' + assEsc(artist),
    'Dialogue: 0,0:00:00.00,' + end + ',Dim,,0,0,0,,{\\an5\\pos(' + cx + ',' + Math.round(H * 0.74) + ')}Waiting for viewers to join'
  ].join('\n') + '\n'
}

function spawnIdleWriter(s, pipe) {
  const proc = spawn(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-re',
    '-f', 'lavfi', '-i', 'color=c=0x0b0d12:s=' + s.W + 'x' + s.H + ':r=10',
    '-vf', 'ass=idle.ass' + fontOption(),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
    '-g', '20', '-b:v', '200k', '-maxrate', '200k', '-bufsize', '400k',
    '-mpegts_flags', '+resend_headers', '-pat_period', '0.2', '-flush_packets', '1',
    '-f', 'mpegts', pipe.fifo
  ], { cwd: s.dir, stdio: 'ignore', windowsHide: true })
  proc.on('error', function () {})
  if (proc.unref) proc.unref()
  pipe.writer = proc
}

function spawnFileWriter(s, pipe) {
  const proc = spawn(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-re',
    '-i', s.res.file,
    '-an', '-sn', '-dn', '-c:v', 'copy',
    '-mpegts_flags', '+resend_headers', '-pat_period', '0.2', '-flush_packets', '1',
    '-f', 'mpegts', pipe.fifo
  ], { stdio: 'ignore', windowsHide: true })
  proc.on('error', function () {})
  if (proc.unref) proc.unref()
  pipe.writer = proc
}

// ---------- room status card ----------

function phaseLabel(s) {
  if (s.phase === 'closed') return 'Ended (' + s.endReason + ')'
  if (s.phase === 'live') return 'LIVE ON AIR'
  if (s.phase === 'finished') return 'Finished (replay window open)'
  return 'Waiting for viewers to join...'
}

function statusText(s, p) {
  const lines = [
    HEAD_ROOM, '',
    sec('TRACK'),
    '> ✦ *Title:* ' + s.res.title,
    '> ◈ *Artist:* ' + s.res.artist,
    '> ◈ *Length:* ' + fmtDur(s.res.duration),
    '',
    sec('ROOM'),
    '> ✦ *Status:* ' + phaseLabel(s)
  ]
  if (s.phase === 'live' && s.playStartedAt) {
    const el = Math.min(s.res.duration, (Date.now() - s.playStartedAt) / 1000)
    lines.push('> ◈ *Progress:* ' + bar(el / s.res.duration, 12) + ' ' + fmtDur(el) + ' / ' + fmtDur(s.res.duration))
  }
  if (s.phase !== 'closed' && s.link) {
    lines.push('> ✦ *Join Link:* ' + String(s.link).replace(/^https?:\/\//i, ''))
  }
  lines.push('')
  if (s.phase === 'closed') lines.push(hint('Room closed. Start a new one with ' + (p || '.') + 'karaoke call'))
  else if (s.phase === 'finished') lines.push(hint(p + 'karaoke replay to sing again, ' + p + 'karaoke stop to close'))
  else lines.push(hint(p + 'karaoke stop to close the room'))
  return lines.join('\n')
}

async function editStatus(s) {
  if (!s.statusKey) return
  const text = statusText(s, s.prefix)
  try {
    await s.conn.sendMessage(s.chat, { text: text, edit: s.statusKey })
  } catch (e) {
    try {
      const sent = await s.conn.sendMessage(s.chat, { text: text })
      if (sent && sent.key) s.statusKey = sent.key
    } catch (e2) {}
  }
}

function refreshStatus(s) {
  s.editChain = s.editChain.then(function () { return editStatus(s) }).catch(function () {})
}

function sendNote(s, text) {
  s.conn.sendMessage(s.chat, { text: text }).catch(function () {})
}

// ---------- session lifecycle ----------

function clearTimers(s) {
  clearTimeout(s.waitTimer)
  clearTimeout(s.endTimer)
  clearTimeout(s.closeTimer)
  clearInterval(s.tick)
}

function finishSession(s, reason) {
  if (sessions.get(s.chat) !== s) return
  sessions.delete(s.chat)
  s.closed = true
  clearTimers(s)
  for (let i = 0; i < s.listeners.length; i++) {
    try { s.coordinator.off(s.listeners[i][0], s.listeners[i][1]) } catch (e) {}
  }
  s.listeners = []
  s.phase = 'closed'
  s.endReason = s.endReason || String(reason || 'ended')
  refreshStatus(s)
  setTimeout(function () {
    closePipe(s.pipe)
    s.pipe = null
    try { fs.rmSync(s.dir, { recursive: true, force: true }) } catch (e) {}
  }, 1000)
}

async function stopSession(s, reason) {
  if (s.closed) return
  s.endReason = reason
  await s.coordinator.endCall(s.callId).catch(function () {})
  finishSession(s, reason)
}

function onSongEnd(s) {
  if (s.closed) return
  s.phase = 'finished'
  killWriter(s.pipe)
  refreshStatus(s)
  sendNote(s, okMsg('SONG FINISHED') + '\n> ◈ The room stays open for ' + Math.round(CFG.replayWindowMs / 60000) + ' min\n' +
    hint(s.prefix + 'karaoke replay to sing again'))
  clearTimeout(s.closeTimer)
  s.closeTimer = setTimeout(function () {
    stopSession(s, 'finished').catch(function () {})
  }, CFG.replayWindowMs)
  if (s.closeTimer.unref) s.closeTimer.unref()
}

// Swap in the karaoke video, then start the audio right after it.
async function playTrack(s) {
  if (s.closed) throw new Error('The room has already ended')
  if (s.switching) throw new Error('Already starting the track, wait a moment')
  s.switching = true
  try {
    clearTimeout(s.endTimer)
    clearTimeout(s.closeTimer)
    const next = openFifoPipe()
    spawnFileWriter(s, next)
    try {
      await withTimeout(s.coordinator.swapVideoSource(s.callId, next.source), CFG.loadTimeoutMs, 'swapVideoSource')
    } catch (e) {
      closePipe(next)
      throw e
    }
    const old = s.pipe
    s.pipe = next
    if (old) closePipe(old)
    if (CFG.audioDelayMs > 0) await sleep(CFG.audioDelayMs)
    await withTimeout(s.coordinator.loadAudio(s.callId, s.res.file), CFG.loadTimeoutMs, 'loadAudio')
    if (s.closed) return
    s.phase = 'live'
    s.playStartedAt = Date.now()
    s.endTimer = setTimeout(function () { onSongEnd(s) }, Math.round(s.res.duration * 1000) + 4000)
    if (s.endTimer.unref) s.endTimer.unref()
    refreshStatus(s)
  } finally {
    s.switching = false
  }
}

function bindCallEvents(s) {
  const coordinator = s.coordinator
  function on(event, fn) {
    coordinator.on(event, fn)
    s.listeners.push([event, fn])
  }
  on('call_state', function (info) {
    if (!info || info.callId !== s.callId || s.closed) return
    if (info.isActive && !s.started) {
      s.started = true
      clearTimeout(s.waitTimer)
      playTrack(s).catch(function (e) {
        sendNote(s, errMsg('Could not start the song') + '\n> ◈ ' + errText(e))
        stopSession(s, 'failed').catch(function () {})
      })
    }
  })
  on('call_ended', function (info) {
    if (info && info.callId === s.callId) finishSession(s, (info.stateData && info.stateData.endReason) || 'call ended')
  })
  on('call_error', function (err) {
    if (s.closed || (err && err.callId && err.callId !== s.callId)) return
    sendNote(s, warnMsg('VoIP notice') + '\n> ◈ ' + errText(err))
  })
}

async function startRoom(m, ctx, res, height) {
  const conn = ctx.conn
  const chat = m.chat || (m.key && m.key.remoteJid)
  const voip = await getVoipInstance(conn)
  try { await voip.listen() } catch (e) { throw new Error('Failed to connect to the VoIP service: ' + errText(e)) }
  const coordinator = voip.coordinator
  if (!coordinator) throw new Error('The VoIP coordinator is not ready yet')
  if (typeof voip.createRoom !== 'function') throw new Error('This VoIP layer has no createRoom')
  const need = ['loadAudio', 'loadVideo', 'swapVideoSource', 'endCall']
  for (let i = 0; i < need.length; i++) {
    if (typeof coordinator[need[i]] !== 'function') throw new Error('The coordinator has no ' + need[i])
  }

  const W = Math.round((height * 16) / 9 / 2) * 2
  const room = await voip.createRoom('silence', videoConfigOf(height), {
    isVideo: true,
    autoEndCall: false,
    autoDowngrade: false,
    safetyMs: CFG.joinWaitMs + Math.round(res.duration * 1000) + CFG.replayWindowMs + 60000
  })

  const s = {
    conn: conn, chat: chat, prefix: ctx.usedPrefix || '.', requester: m.sender,
    coordinator: coordinator, callId: room.callId, link: room.link || '',
    res: res, W: W, H: height, dir: null, pipe: null,
    phase: 'waiting', started: false, closed: false, switching: false,
    listeners: [], editChain: Promise.resolve(), statusKey: null,
    waitTimer: null, endTimer: null, closeTimer: null, tick: null,
    playStartedAt: 0, endReason: ''
  }
  if (room.on) {
    room.on('error', function (err) {
      if (!s.closed) sendNote(s, warnMsg('Room alert') + '\n> ◈ ' + errText(err))
    })
  }
  bindCallEvents(s)
  sessions.set(chat, s)

  try {
    s.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-call-'))
    fs.writeFileSync(path.join(s.dir, 'idle.ass'), idleAssText(W, height, res.title, res.artist), 'utf8')
    s.pipe = openFifoPipe()
    spawnIdleWriter(s, s.pipe)
    await withTimeout(coordinator.loadVideo(s.callId, s.pipe.source), CFG.loadTimeoutMs, 'loadVideo')
  } catch (e) {
    coordinator.endCall(s.callId).catch(function () {})
    finishSession(s, 'failed')
    throw new Error('Could not prepare the video pipeline: ' + errText(e))
  }

  s.waitTimer = setTimeout(function () {
    if (s.closed || s.started) return
    sendNote(s, '〘 ⏳ 〙 *Karaoke room timed out*\n> ◈ Nobody joined in ' + Math.round(CFG.joinWaitMs / 60000) + ' minutes')
    stopSession(s, 'no viewers').catch(function () {})
  }, CFG.joinWaitMs)
  if (s.waitTimer.unref) s.waitTimer.unref()

  s.tick = setInterval(function () {
    if (!s.closed && s.phase === 'live') refreshStatus(s)
  }, CFG.tickMs)
  if (s.tick.unref) s.tick.unref()

  try {
    const sent = await conn.sendMessage(chat, { text: statusText(s, s.prefix) }, (m.raw && m.raw.key) ? { quoted: m.raw } : {})
    s.statusKey = (sent && sent.key) || null
  } catch (e) {
    coordinator.endCall(s.callId).catch(function () {})
    finishSession(s, 'failed')
    throw new Error('Could not send the room card: ' + errText(e))
  }
  return s
}

// ---------- plugin entry ----------

function canControl(m, ctx, s) {
  return !!(ctx.isOwner || m.senderIsOwner || ctx.isAdmin || m.senderIsAdmin || s.requester === m.sender)
}

async function handler(m, ctx) {
  const conn = ctx.conn
  const prefix = ctx.usedPrefix || '.'
  const command = String(ctx.command || '').toLowerCase()
  const args = Array.isArray(ctx.args) ? ctx.args.slice() : []
  const chat = m.chat || (m.key && m.key.remoteJid)
  const isOwner = !!(ctx.isOwner || m.senderIsOwner)
  const first = String(args[0] || '').toLowerCase()
  const session = sessions.get(chat)

  if (!args.length && (command === 'karaoke' || command === 'kara')) { skipQuota(m, ctx); return m.reply(helpText(prefix)) }
  if (first === 'help') { skipQuota(m, ctx); return m.reply(helpText(prefix)) }

  if (first === 'cache') {
    skipQuota(m, ctx)
    const ci = cacheInfo()
    return m.reply(HEAD + '\n\n' + sec('CACHE') + '\n> ◈ *Renders:* ' + ci.count + '\n> ◈ *Size:* ' + fmtSize(ci.bytes))
  }
  if (first === 'clear') {
    skipQuota(m, ctx)
    if (!isOwner) return m.reply(errMsg('Owner only'))
    if (sessions.size) return m.reply(warnMsg('A karaoke room is running') + '\n' + hint('Close it first, the cache holds its video file'))
    return m.reply(okMsg('CACHE CLEARED') + '\n> ◈ *Files removed:* ' + clearCache())
  }

  // room controls: a single word only, so song titles still work
  if (args.length === 1 && ['stop', 'end', 'leave', 'replay', 'restart', 'status', 'now'].indexOf(first) !== -1) {
    skipQuota(m, ctx)
    if (!session || session.closed) return m.reply(warnMsg('No karaoke room in this chat') + '\n' + hint(prefix + 'karaoke call artist - title'))
    if (first === 'status' || first === 'now') return m.reply(statusText(session, prefix))
    if (!canControl(m, ctx, session)) return m.reply(errMsg('Only the requester, an admin or the owner can do this'))
    if (first === 'stop' || first === 'end' || first === 'leave') {
      await stopSession(session, 'stopped by user')
      return m.reply(okMsg('ROOM CLOSED'))
    }
    if (!session.started) return m.reply(warnMsg('Nobody has joined yet') + '\n' + hint('The song starts when the first viewer joins'))
    try {
      if (typeof m.react === 'function') await m.react('🔁').catch(function () {})
      await playTrack(session)
    } catch (e) {
      return m.reply(errMsg('Replay failed') + '\n> ◈ ' + errText(e))
    }
    return
  }

  // song request
  let callMode = command === 'karaokecall' || command === 'kcall'
  if (['call', 'room', 'vc'].indexOf(first) !== -1) {
    callMode = true
    args.shift()
  }
  let offsetMs = 0
  let height = 480
  const words = []
  args.forEach(function (a) {
    const lo = String(a).toLowerCase()
    if (lo === 'mode:call') { callMode = true; return }
    const o = /^offset[:=]([+-]?\d+(?:\.\d+)?)s?$/i.exec(a)
    if (o) { offsetMs = Math.round(parseFloat(o[1]) * 1000); return }
    const q = /^q[:=](360|480|720)p?$/i.exec(a)
    if (q) { height = parseInt(q[1], 10); return }
    words.push(a)
  })
  const query = words.join(' ').replace(/\s+/g, ' ').trim()
  if (query.length < 2) { skipQuota(m, ctx); return m.reply(warnMsg('Missing song name') + '\n' + hint('Example: ' + prefix + 'karaoke ' + (callMode ? 'call ' : '') + 'artist - title')) }
  if (query.length > 120) { skipQuota(m, ctx); return m.reply(warnMsg('Song name is too long')) }

  if (callMode) {
    if (session && !session.closed) { skipQuota(m, ctx); return m.reply(warnMsg('A karaoke room is already open here') + '\n' + hint(prefix + 'karaoke stop')) }
    if (sessions.size || otherCallActive()) {
      skipQuota(m, ctx)
      return m.reply(warnMsg('Another call is running (karaoke, tv or music)') + '\n' + hint('The bot handles one call at a time'))
    }
  }
  if (global.karaokeBusy) { skipQuota(m, ctx); return m.reply(warnMsg('A karaoke render is already running') + '\n' + hint('Try again in a minute')) }

  global.karaokeBusy = true
  const react = async function (e) { try { if (typeof m.react === 'function') await m.react(e) } catch (e2) {} }
  try {
    await react('⏳')
    await m.reply('〘 ⏳ 〙 *Building your karaoke video*\n> ◈ *Song:* ' + query + '\n> ◈ *Mode:* ' + (callMode ? 'video call room' : 'video file') + '\n' + hint('This can take 1 to 3 minutes'))
    const res = await renderKaraoke(query, { offsetMs: offsetMs, height: height })
    global.karaokeBusy = false

    if (callMode) {
      if (sessions.size || otherCallActive()) throw new Error('Another call started while rendering, try again')
      await startRoom(m, ctx, res, height)
      await react('✓')
      return
    }

    const sync = res.diffSec <= 3 ? 'tight' : (res.diffSec <= 8 ? 'good' : 'loose (may drift)')
    const caption = [
      okMsg('KARAOKE READY'), '',
      sec('TRACK'),
      '> ◈ *Title:* ' + res.title,
      '> ◈ *Artist:* ' + res.artist,
      '> ◈ *Length:* ' + fmtDur(res.duration),
      '> ◈ *Lyric lines:* ' + res.lines,
      '> ◈ *Sync match:* ' + sync + (res.cached ? ' (cached)' : ''),
      '',
      hint('Out of sync? Try ' + prefix + 'karaoke ' + query + ' offset:+0.4')
    ].join('\n')
    const buf = fs.readFileSync(res.file)
    const quoted = (m.raw && m.raw.key) ? { quoted: m.raw } : {}
    if (buf.length > 60 * 1048576) {
      await conn.sendMessage(chat, { document: buf, mimetype: 'video/mp4', fileName: res.artist + ' - ' + res.title + '.mp4', caption: caption }, quoted)
    } else {
      await conn.sendMessage(chat, { video: buf, mimetype: 'video/mp4', caption: caption }, quoted)
    }
    await react('✓')
  } catch (e) {
    skipQuota(m, ctx)
    await react('✕')
    return m.reply(errMsg('Karaoke failed') + '\n> ◈ ' + errText(e).slice(0, 300))
  } finally {
    global.karaokeBusy = false
  }
}

handler.help = ['karaoke', 'karaoke call']
handler.tags = ['downloader']
handler.command = ['karaoke', 'kara', 'karaokecall', 'kcall']
handler.limit = true
handler.cooldown = 10000

export default handler