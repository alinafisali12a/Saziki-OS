/**
 * plugins/ai.js
 * Saziki AI: chat with memory + vision (images, videos, links), quick modes,
 * provider/model picking, markdown cleanup, long answer splitting.
 * Commands: ai | ask | sazikiai
 * Needs: @sohima/saziki-ai >= 1.1.0
 * Env: AI_TIMEOUT_MS (default 90000)
 * Optional config.js keys: aiKeys { gemini, groq, mistral, ... }, aiCustomProviders [ ... ]
 */
import fs from 'fs'
import path from 'path'

var STORE_FILE = path.join(process.cwd(), 'database', 'ai-sessions.json')
var TIMEOUT_MS = Math.max(15000, parseInt(process.env.AI_TIMEOUT_MS || '90000', 10) || 90000)
var MAX_INPUT = 8000
var CHUNK = 3500
var MAX_GENS = 500
var MAX_IMAGES = 4
var MAX_VIDEO_BYTES = 50 * 1024 * 1024
var BT = String.fromCharCode(96)
var FENCE = BT + BT + BT

var MODE_ALIASES = {
  translate: 'translate', tr: 'translate',
  summarize: 'summarize', sum: 'summarize', tldr: 'summarize',
  explain: 'explain', eli5: 'eli5',
  fix: 'fix', grammar: 'fix',
  code: 'code', short: 'short',
  describe: 'describe', see: 'describe', look: 'describe',
  ocr: 'ocr', read: 'ocr', text: 'ocr'
}

var MODE_LABELS = {
  summarize: 'Summarize', explain: 'Explain', eli5: 'Explain simply',
  fix: 'Fix text', code: 'Code', short: 'Short answer',
  describe: 'Describe', ocr: 'Read text'
}

var busy = new Set()
var ai = null
var gens = null

/* ------------------------------------------------------------------ */
/* styled message helpers (same look as the other Saziki plugins)      */
/* ------------------------------------------------------------------ */

function okMsg(t) { return '   *' + t + '*' }
function errMsg(t) { return '   *' + t + '*' }
function warnMsg(t) { return '   *' + t + '*' }
function busyMsg(t) { return '   *' + t + '*' }
function hint(t) { return ' _' + t + '_' }
function sec(t) { return ' *' + t + '*' }

/* ------------------------------------------------------------------ */
/* library loader (lazy, so a missing package does not break loading)  */
/* ------------------------------------------------------------------ */

async function loadAI() {
  if (ai) return ai
  var mod = await import('@sohima/saziki-ai')
  var lib = mod.default && typeof mod.createAI !== 'function' ? mod.default : mod
  if (typeof lib.createAI !== 'function') throw new Error('createAI export was not found in @sohima/saziki-ai')

  var cfg = {}
  try {
    var cmod = await import('../config.js')
    cfg = cmod.default || cmod.config || cmod || {}
  } catch (err) {}

  var client = lib.createAI({
    timeout: TIMEOUT_MS,
    apiKeys: cfg.aiKeys && typeof cfg.aiKeys === 'object' ? cfg.aiKeys : {},
    customProviders: Array.isArray(cfg.aiCustomProviders) ? cfg.aiCustomProviders : []
  })
  if (typeof client.refreshModels !== 'function') {
    throw new Error('Update @sohima/saziki-ai to version 1.1.0 or newer (vision support)')
  }
  ai = client
  return ai
}

/* ------------------------------------------------------------------ */
/* conversation memory scope                                           */
/* ------------------------------------------------------------------ */

function loadGens() {
  if (gens) return gens
  gens = {}
  try {
    var data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
    if (data && data.gens && typeof data.gens === 'object') gens = data.gens
  } catch (err) {}
  return gens
}

function saveGens() {
  try {
    var keys = Object.keys(gens)
    if (keys.length > MAX_GENS) {
      for (var i = 0; i < keys.length - MAX_GENS; i++) delete gens[keys[i]]
    }
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true })
    var tmp = STORE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ gens: gens }))
    fs.renameSync(tmp, STORE_FILE)
  } catch (err) {}
}

function senderNum(m) {
  return String(m.sender || '').split('@')[0].split(':')[0]
}

function scopeKey(m) {
  var chat = String(m.chat || '')
  if (chat.endsWith('@g.us')) return chat + ':' + senderNum(m)
  return chat
}

function conversationId(key) {
  var g = loadGens()[key]
  return g ? key + '#' + g : key
}

function resetConversation(key) {
  loadGens()[key] = Date.now().toString(36)
  saveGens()
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

async function react(m, emoji) {
  try { if (typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms) })
}

function clip(s) {
  s = String(s || '')
  return s.length > MAX_INPUT ? s.slice(0, MAX_INPUT) : s
}

function quotedText(m) {
  if (!m || !m.quoted) return ''
  var q = m.quoted
  var t = q.text || q.caption || q.body || ''
  return typeof t === 'string' ? t.trim() : ''
}

function extractText(result) {
  if (typeof result === 'string') return result
  if (result && typeof result === 'object') {
    var t = result.text || result.response || result.answer || result.output || result.content || result.message
    if (typeof t === 'string') return t
  }
  return ''
}

function friendlyError(err) {
  var msg = String(err && err.message ? err.message : (err || 'unknown error'))
  if (/timed out|timeout|ETIMEDOUT/i.test(msg)) return 'The AI took too long to answer. Try again or shorten the question.'
  if (/429|rate limit|too many/i.test(msg)) return 'The AI is busy right now (rate limited). Try again in a minute.'
  if (/Cannot find package|ERR_MODULE_NOT_FOUND/i.test(msg)) return 'The package @sohima/saziki-ai is not installed.'
  if (/is not available\. It requires an API key/i.test(msg)) return 'That provider has no API key configured on this bot.'
  if (/cannot analyze images/i.test(msg)) return 'That provider or model cannot look at images. Use ai models to see which can.'
  if (/No available provider can analyze/i.test(msg)) return 'No vision model is available. Add a Gemini or Groq key, or try again later.'
  return msg.replace(/\s+/g, ' ').slice(0, 220)
}

/* ------------------------------------------------------------------ */
/* media detection and download                                        */
/* ------------------------------------------------------------------ */

function mimeOf(holder) {
  try {
    if (holder.msg && holder.msg.mimetype) return String(holder.msg.mimetype)
    var t = holder.mtype
    if (t && holder.message && holder.message[t] && holder.message[t].mimetype) return String(holder.message[t].mimetype)
  } catch (err) {}
  return ''
}

// kind: image | video | null
function mediaKind(holder) {
  if (!holder || typeof holder.download !== 'function') return null
  var t = String(holder.mtype || '')
  if (t === 'imageMessage' || t === 'stickerMessage') return 'image'
  if (t === 'videoMessage' || t === 'ptvMessage') return 'video'
  if (t === 'documentMessage') {
    var mime = mimeOf(holder)
    if (/^image\//i.test(mime)) return 'image'
    if (/^video\//i.test(mime)) return 'video'
  }
  return null
}

function declaredSize(holder) {
  try {
    var node = holder.msg || (holder.message && holder.message[holder.mtype]) || {}
    var v = node.fileLength
    var n = Number(v && typeof v === 'object' && v.toString ? v.toString() : v)
    return Number.isFinite(n) ? n : 0
  } catch (err) { return 0 }
}

// Collect images/videos from the replied message and from the command message itself.
async function collectMedia(m) {
  var out = { images: [], videos: [], skipped: [] }
  var holders = [m.quoted, m]
  for (var i = 0; i < holders.length; i++) {
    var h = holders[i]
    var kind = mediaKind(h)
    if (!kind) continue
    if (kind === 'image' && out.images.length >= MAX_IMAGES) continue
    if (kind === 'video' && out.videos.length >= 1) continue
    if (kind === 'video' && declaredSize(h) > MAX_VIDEO_BYTES) {
      out.skipped.push('Video is larger than ' + Math.round(MAX_VIDEO_BYTES / 1048576) + ' MB')
      continue
    }
    try {
      var buf = await h.download()
      if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('empty download')
      if (kind === 'video' && buf.length > MAX_VIDEO_BYTES) {
        out.skipped.push('Video is larger than ' + Math.round(MAX_VIDEO_BYTES / 1048576) + ' MB')
        continue
      }
      var item = { buffer: buf }
      var mime = mimeOf(h)
      if (mime) item.mimeType = mime
      if (kind === 'image') out.images.push(item)
      else out.videos.push(item)
    } catch (err) {
      out.skipped.push('Could not download a ' + kind + ' (it may have expired)')
    }
  }
  return out
}

/* ------------------------------------------------------------------ */
/* prompt building                                                     */
/* ------------------------------------------------------------------ */

function buildModePrompt(mode, lang, body, hasMedia) {
  var tail = body ? '\n\n' + body : ''
  if (mode === 'translate') {
    if (hasMedia && !body) return 'Translate all the text you can see in the attached media to ' + lang + '. Reply with the translation only.'
    return 'Translate the following text to ' + lang + '. Reply with the translation only.' + tail
  }
  if (mode === 'summarize') {
    if (hasMedia && !body) return 'Summarize the attached media in a few short bullet points.'
    return 'Summarize the following text in a few short bullet points.' + tail
  }
  if (mode === 'explain') {
    if (hasMedia && !body) return 'Explain what the attached media shows, clearly and step by step.'
    return 'Explain the following clearly, step by step, with a small example if useful.' + tail
  }
  if (mode === 'eli5') {
    if (hasMedia && !body) return 'Explain what the attached media shows like I am five years old, in simple words.'
    return 'Explain the following like I am five years old, in simple words.' + tail
  }
  if (mode === 'fix') return 'Fix the spelling and grammar of the following text. Reply with the corrected text only.' + tail
  if (mode === 'code') return 'Write clean, working code for this request. Give the code first, then a one line explanation.' + tail
  if (mode === 'describe') return 'Describe the attached media in detail.' + (body ? ' Focus on: ' + body : '')
  if (mode === 'ocr') return 'Extract all the text visible in the attached media, keeping the original order and line breaks. Reply with the text only.' + (body ? '\n\nExtra instruction: ' + body : '')
  return 'Answer briefly in at most three sentences.' + tail
}

/* ------------------------------------------------------------------ */
/* answer formatting (markdown to WhatsApp)                            */
/* ------------------------------------------------------------------ */

function convertPlain(s) {
  return s
    .replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, '')
    .replace(/^\s{0,3}#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/^(\s*)[-*]\s+/gm, '$1• ')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
    .replace(/\n{3,}/g, '\n\n')
}

function formatAnswer(text) {
  var parts = String(text || '').replace(/\r/g, '').split(FENCE)
  for (var i = 0; i < parts.length; i++) {
    if (i % 2 === 0) parts[i] = convertPlain(parts[i])
    else parts[i] = parts[i].replace(/^[A-Za-z0-9+#_-]{1,15}\n/, '')
  }
  return parts.join(FENCE).trim()
}

function fenceCount(s) {
  return s.split(FENCE).length - 1
}

function splitChunks(text, size) {
  var out = []
  var rest = text
  var carry = ''
  while (rest.length > size) {
    var cut = rest.lastIndexOf('\n\n', size)
    if (cut < size * 0.4) cut = rest.lastIndexOf('\n', size)
    if (cut < size * 0.4) cut = rest.lastIndexOf(' ', size)
    if (cut < size * 0.4) cut = size
    var piece = carry + rest.slice(0, cut).trim()
    if (fenceCount(piece) % 2 === 1) {
      piece += '\n' + FENCE
      carry = FENCE + '\n'
    } else {
      carry = ''
    }
    out.push(piece)
    rest = rest.slice(cut).replace(/^\s+/, '')
  }
  out.push(carry + rest)
  return out
}

/* ------------------------------------------------------------------ */
/* sending                                                             */
/* ------------------------------------------------------------------ */

function sendText(conn, m, text) {
  return conn.sendMessage(m.chat, { text: text }, { quoted: m.raw || m })
}

async function editOrSend(conn, m, sent, text) {
  if (sent && sent.key) {
    try {
      await conn.sendMessage(m.chat, { text: text, edit: sent.key })
      return sent
    } catch (err) {}
  }
  return sendText(conn, m, text)
}

function helpText(prefix) {
  return [
    ' *SAZIKI AI* ',
    '',
    sec('CHAT'),
    '>  *Question:* ' + prefix + 'ai your question',
    '>  *Reply to a message:* ' + prefix + 'ai (uses the quoted text)',
    '>  *Reply + question:* ' + prefix + 'ai what does this mean',
    '',
    sec('SEE (images, videos, links)'),
    '>  *Photo or sticker:* send it with the caption ' + prefix + 'ai what is this',
    '>  *Reply to a photo/video:* ' + prefix + 'ai describe | ocr | translate french',
    '>  *Video:* Gemini watches it; other models get sampled frames + speech',
    '>  *Links:* paste a web page, image, video or YouTube link in your question',
    '',
    sec('MODES'),
    '>  ' + prefix + 'ai translate <lang> <text>',
    '>  ' + prefix + 'ai summarize | explain | eli5 | fix | code | short',
    '>  ' + prefix + 'ai describe | ocr (on a replied or attached photo/video)',
    '',
    sec('OPTIONS'),
    '>  *model:name* picks a model, *provider:name* picks a provider (default auto)',
    '>  ' + prefix + 'ai models: providers, vision support and models',
    '>  ' + prefix + 'ai reset: start a fresh conversation',
    '>  ' + prefix + 'ai status / ai refresh (owner)',
    '',
    hint('In groups every member has a private memory')
  ].join('\n')
}

/* ------------------------------------------------------------------ */
/* info sub commands                                                   */
/* ------------------------------------------------------------------ */

function modelsText(client, prefix) {
  var rows = client.getProviders()
  var lines = [' *AI PROVIDERS* ', '']
  rows.forEach(function (p) {
    var flags = []
    flags.push(p.available ? 'ready' : 'needs key')
    if (p.supportsVision) flags.push('vision')
    if (p.supportsVideo) flags.push('video')
    if (p.supportsYouTube) flags.push('youtube')
    if (p.supportsStreaming) flags.push('stream')
    lines.push('>  *' + p.name + '* [' + flags.join(', ') + ']')
    var shown = p.models.slice(0, 4).join(', ')
    if (shown) lines.push('>    ' + shown + (p.models.length > 4 ? ' (+' + (p.models.length - 4) + ')' : ''))
    if (p.supportsVision && p.visionModels && p.visionModels.length) {
      lines.push('>    vision: ' + p.visionModels.slice(0, 3).join(', ') + (p.visionModels.length > 3 ? ' (+' + (p.visionModels.length - 3) + ')' : ''))
    }
  })
  lines.push('', hint('Use provider:name and model:name, e.g. ' + prefix + 'ai provider:gemini describe'))
  return lines.join('\n')
}

function statusText(client) {
  var rows = client.getProviderStatus()
  var lines = [' *AI STATUS* ', '']
  rows.forEach(function (p) {
    var state = !p.available ? 'no key' : (p.state === 'up' ? 'up' : 'cooling down')
    var extra = ''
    if (p.lastLatency) extra += ', ' + p.lastLatency + 'ms'
    if (p.failures) extra += ', failures ' + p.failures
    lines.push('>  *' + p.name + '*: ' + state + extra)
    if (p.lastError && p.state !== 'up') lines.push('>    ' + String(p.lastError).slice(0, 90))
  })
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

async function handler(m, ctx) {
  ctx = ctx || {}
  var conn = ctx.conn
  var prefix = ctx.usedPrefix || '.'
  var isOwner = !!(ctx.isOwner || m.senderIsOwner)

  var words = Array.isArray(ctx.args)
    ? ctx.args.map(String)
    : String(ctx.args == null ? '' : ctx.args).split(/\s+/)
  words = words.filter(Boolean)

  var model = ''
  var provider = ''
  words = words.filter(function (w) {
    var mm = /^model:([\w.\-\/:]{1,80})$/i.exec(w)
    if (mm) { model = mm[1]; return false }
    var pp = /^provider:([\w\-]{1,31})$/i.exec(w)
    if (pp) { provider = pp[1].toLowerCase(); return false }
    return true
  })

  var key = scopeKey(m)
  var first = words.length ? words[0].toLowerCase() : ''

  if (words.length === 1 && (first === 'reset' || first === 'new' || first === 'clear')) {
    resetConversation(key)
    await react(m, '')
    return sendText(conn, m, okMsg('Memory cleared') + '\n>  The next question starts a fresh conversation.')
  }
  if (words.length === 1 && first === 'help') {
    return sendText(conn, m, helpText(prefix))
  }
  if (words.length === 1 && (first === 'models' || first === 'providers' || first === 'status' || first === 'refresh')) {
    try {
      var client = await loadAI()
      if (first === 'models' || first === 'providers') return sendText(conn, m, modelsText(client, prefix))
      if (!isOwner) return sendText(conn, m, errMsg('Owner only'))
      if (first === 'status') return sendText(conn, m, statusText(client))
      await react(m, '')
      var res = await client.refreshModels()
      var lines = [' *MODELS REFRESHED* ', '']
      res.forEach(function (r) {
        lines.push('>  *' + r.provider + '*: ' + (r.ok ? r.models + ' models, ' + r.vision + ' vision' : 'skipped (' + String(r.error || '').slice(0, 60) + ')'))
      })
      await react(m, '')
      return sendText(conn, m, lines.join('\n'))
    } catch (err) {
      return sendText(conn, m, errMsg('AI failed') + '\n>  ' + friendlyError(err))
    }
  }

  var qText = quotedText(m)
  var mode = MODE_ALIASES[first] || ''

  // Media from the replied message and from the command message itself.
  var media = await collectMedia(m)
  var hasMedia = media.images.length > 0 || media.videos.length > 0

  var prompt = ''
  var label = 'Chat'

  if (mode) {
    var rest = words.slice(1)
    var lang = ''
    if (mode === 'translate') {
      lang = rest.shift() || ''
      if (!/^[A-Za-z-]{2,20}$/.test(lang)) {
        return sendText(conn, m, warnMsg('Language missing') + '\n>  Example: ' + prefix + 'ai translate french good morning\n\n' + hint('Or reply to a message or photo with ' + prefix + 'ai translate french'))
      }
    }
    var body = rest.join(' ').trim() || (hasMedia ? '' : qText)
    if (!body && !hasMedia) {
      return sendText(conn, m, warnMsg('Nothing to work on') + '\n>  Add some text after the mode, or reply to a message or a photo.\n\n' + hint(prefix + 'ai help shows all modes'))
    }
    if ((mode === 'describe' || mode === 'ocr') && !hasMedia) {
      return sendText(conn, m, warnMsg('No photo or video found') + '\n>  Reply to a photo/video with ' + prefix + 'ai ' + first + ', or send one with that caption.')
    }
    prompt = buildModePrompt(mode, lang, clip(body), hasMedia)
    label = mode === 'translate' ? 'Translate to ' + lang : MODE_LABELS[mode]
  } else {
    prompt = words.join(' ').trim()
    if (prompt && qText && !hasMedia) prompt = 'Context (quoted message):\n' + clip(qText) + '\n\nRequest: ' + clip(prompt)
    else if (!prompt && !hasMedia) prompt = clip(qText)
    else prompt = clip(prompt)
    if (hasMedia) label = media.videos.length ? 'Look at video' : 'Look at photo'
  }

  // A link in the text is fine on its own: the library reads it.
  if (!prompt && !hasMedia) return sendText(conn, m, helpText(prefix))

  if (media.skipped.length && !hasMedia && !prompt) {
    return sendText(conn, m, errMsg('Media not usable') + '\n>  ' + media.skipped[0])
  }

  if (busy.has(key)) {
    return sendText(conn, m, warnMsg('Still working') + '\n>  Wait for the previous answer first.')
  }
  busy.add(key)

  var sent = null
  var ticker = null
  var timer = null
  var timedOut = false
  var started = Date.now()
  var controller = new AbortController()

  try {
    await react(m, '')
    sent = await sendText(conn, m, busyMsg('Thinking') + '\n>  *Mode:* ' + label + (hasMedia ? '\n>  *Media:* ' + media.images.length + ' photo(s), ' + media.videos.length + ' video(s)' : '') + '\n\n' + hint('Your answer is on the way'))

    var pulse = function () {
      try {
        if (typeof conn.sendPresenceUpdate === 'function') conn.sendPresenceUpdate('composing', m.chat)
      } catch (err) {}
    }
    pulse()
    ticker = setInterval(pulse, 8000)

    var client2 = await loadAI()
    timer = setTimeout(function () { timedOut = true; controller.abort() }, TIMEOUT_MS * (media.videos.length ? 2 : 1))

    var request = {
      prompt: prompt,
      model: model || 'auto',
      conversationId: conversationId(key),
      signal: controller.signal
    }
    if (provider) request.provider = provider
    if (media.images.length) request.images = media.images
    if (media.videos.length) request.videos = media.videos

    var result = await client2.ask(request)

    var answer = formatAnswer(extractText(result))
    if (!answer) answer = '*No result*'

    var secs = ((Date.now() - started) / 1000).toFixed(1)
    var chunks = splitChunks(answer, CHUNK)

    var foot = []
    if (result && result.provider) foot.push(result.provider + (result.model ? '/' + result.model : ''))
    else foot.push(model || 'auto')
    if (result && result.media && result.media.mode && result.media.mode !== 'text') foot.push(result.media.mode)
    foot.push(secs + 's')
    var note = ''
    if (media.skipped.length) note += '\n' + hint(media.skipped[0])
    if (result && Array.isArray(result.warnings) && result.warnings.length) note += '\n' + hint(String(result.warnings[0]).slice(0, 120))
    chunks[chunks.length - 1] += '\n\n' + hint(foot.join(', ')) + note

    await editOrSend(conn, m, sent, chunks[0])
    for (var i = 1; i < chunks.length; i++) {
      await sleep(500)
      await sendText(conn, m, chunks[i])
    }
    await react(m, '')
  } catch (err) {
    try { console.error('[SAZIKI AI ERROR]', err) } catch (e) {}
    await react(m, '')
    var failText = timedOut ? 'The AI took too long to answer. Try again or shorten the question.' : friendlyError(err)
    var msg = errMsg('AI failed') + '\n>  ' + failText + '\n\n' + hint('Try again, or use ' + prefix + 'ai reset')
    await editOrSend(conn, m, sent, msg)
  } finally {
    if (timer) clearTimeout(timer)
    if (ticker) clearInterval(ticker)
    busy.delete(key)
  }
}

handler.help = ['ai <text>', 'ai describe', 'ai ocr', 'ai models', 'ai reset', 'ai translate <lang> <text>']
handler.tags = ['ai', 'tools']
handler.command = ['ai', 'ask', 'sazikiai']
handler.cooldown = 3000

export default handler
