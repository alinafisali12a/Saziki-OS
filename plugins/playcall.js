import yts from 'yt-search'
import logger from '../lib/print.js'
import { downloadQueue, enqueue } from '../lib/queue.js'
import { downloadMedia, safeUnlink } from '../lib/downloader.js'
import {
  requireVoip,
  attachCallEvents,
  formatVoipError,
  hangupCalls,
  listCalls,
  coerceCallMedia,
  hasVideoMedia,
  VIDEO_RESOLUTIONS
} from '../lib/voip.js'

const DEFAULT_RESOLUTION = '720p'
const CLEANUP_DELAY_MS = 20 * 60_000
const YT_ID_RE = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/))([A-Za-z0-9_-]{11})/i

const waSessions = (global.waCallSessions ||= new Map())

const cleanUrl = (url) => {
  const match = YT_ID_RE.exec(String(url || ''))
  return match ? `https://www.youtube.com/watch?v=${match[1]}` : String(url || '').trim()
}

const normalizeNumber = (jid) => {
  const digits = String(jid || '').split('@')[0].replace(/\D/g, '')
  return digits || null
}

const cleanupLater = (filePath, delayMs = CLEANUP_DELAY_MS) => {
  if (!filePath) return
  setTimeout(() => safeUnlink(filePath), delayMs).unref?.()
}

async function destroyWaSession(chatId, reason = 'stopped') {
  const session = waSessions.get(chatId)
  if (!session) return false
  waSessions.delete(chatId)
  session.closed = true
  if (session.timer) {
    clearTimeout(session.timer)
    session.timer = null
  }
  try {
    if (session.target) await hangupCalls(session.target)
  } catch {}
  if (session.file) safeUnlink(session.file)
  if (session.statusKey && session.conn) {
    await session.conn
      .sendMessage(
        chatId,
        {
          text: `〘 ✓ 〙 *Stream Ended*\n▷ Call session closed (${reason}).`,
          edit: session.statusKey
        }
      )
      .catch(() => {})
  }
  return true
}

async function resolveYouTubeTarget(query) {
  const linkMatch = /https?:\/\/\S+/i.exec(query)
  if (linkMatch) {
    const cleaned = cleanUrl(linkMatch[0])
    const id = YT_ID_RE.exec(cleaned)?.[1]
    const meta = id ? await yts({ videoId: id }).catch(() => null) : null
    return {
      url: cleaned,
      title: meta?.title || cleaned,
      duration: meta?.duration?.timestamp || meta?.timestamp || ''
    }
  }

  const res = await yts(query)
  const first = (res?.videos || [])[0]
  if (!first?.url) throw new Error('No matching results found on YouTube.')
  return {
    url: cleanUrl(first.url),
    title: first.title || query,
    duration: first.timestamp || ''
  }
}

async function handlePlay(m, { conn, text = '', args = [], usedPrefix = '.', command = 'play' }) {
  const rawInput = String(text || args.join(' ') || '').trim()
  if (!rawInput) {
    return m.reply(
      [
        '⌘ *𝗩𝗢𝗜𝗣 𝗠𝗘𝗗𝗜𝗔 𝗣𝗟𝗔𝗬𝗘𝗥* ⌘',
        '',
        `> ◈ *Audio:* ${usedPrefix}${command} <song or link>`,
        `> ◈ *Video:* ${usedPrefix}${command} <video or link> --video [720p]`,
        `> ◈ *Loop:* Add \`--loop\` to repeat stream`,
        `> ◈ *Stop:* ${usedPrefix}stop`,
        '',
        '▷ _Streams YouTube audio or video directly into a WhatsApp call._'
      ].join('\n')
    )
  }

  const isVideo = /--video\b/i.test(rawInput)
  const resMatch = /\b(240p|360p|480p|720p|1080p)\b/i.exec(rawInput)
  const resolution =
    resMatch && VIDEO_RESOLUTIONS.includes(resMatch[1].toLowerCase())
      ? resMatch[1].toLowerCase()
      : DEFAULT_RESOLUTION
  const loop = /\b--loop\b/i.test(rawInput)

  const query = rawInput
    .replace(/--video\b/gi, ' ')
    .replace(/--loop\b/gi, ' ')
    .replace(/\b(240p|360p|480p|720p|1080p)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!query) {
    return m.reply('〘 ✕ 〙 *Missing Query*\n▷ Please provide a song/video title or a YouTube URL.')
  }

  const target = normalizeNumber(m.mentionedJid?.[0] || m.sender)
  if (!target) {
    return m.reply('〘 ✕ 〙 *Invalid Target*\n▷ Could not determine the target phone number for the call.')
  }

  let voip
  try {
    voip = requireVoip()
  } catch (err) {
    return m.reply(`〘 ✕ 〙 *VoIP Error*\n▷ ${formatVoipError(err)}`)
  }

  const statusMsg = await conn
    .sendMessage(
      m.chat,
      { text: `✦ *Searching YouTube for:* _"${query}"_...` },
      { quoted: m }
    )
    .catch(() => null)
  const statusKey = statusMsg?.key || null

  const edit = async (msg) => {
    if (!statusKey) return m.reply(msg).catch(() => {})
    try {
      await conn.sendMessage(m.chat, { text: msg, edit: statusKey })
    } catch {
      await m.reply(msg).catch(() => {})
    }
  }

  let downloaded = null
  try {
    const resolved = await resolveYouTubeTarget(query)
    await edit(
      [
        '⌘ *𝗣𝗥𝗘𝗣𝗔𝗥𝗜𝗡𝗚 𝗦𝗧𝗥𝗘𝗔𝗠* ⌘',
        '',
        `> ✦ *Track:* ${resolved.title}`,
        resolved.duration ? `> ✦ *Duration:* ${resolved.duration}` : null,
        `> ✦ *Format:* ${isVideo ? `Video • ${resolution}` : 'Audio Stream'}`,
        '> ✦ *Status:* Downloading media...'
      ]
        .filter(Boolean)
        .join('\n')
    )

    downloaded = await enqueue(
      downloadQueue,
      () => downloadMedia(resolved.url, { audio: !isVideo }),
      {
        onWait: (pos) =>
          edit(
            [
              '⌘ *𝗤𝗨𝗘𝗨𝗘𝗗* ⌘',
              '',
              `> ✦ *Track:* ${resolved.title}`,
              `> ✦ *Position:* #${pos} in queue`,
              '> ✦ *Status:* Waiting for available slot...'
            ].join('\n')
          )
      }
    )

    const filePath = downloaded?.file
    if (!filePath) throw new Error('Downloaded media file was not found.')

    if (waSessions.has(m.chat)) {
      await destroyWaSession(m.chat, 'replaced').catch(() => {})
    }

    const title = downloaded?.title || resolved.title || 'Media'
    await edit(
      [
        '⌘ *𝗗𝗜𝗔𝗟𝗜𝗡𝗚 𝗧𝗔𝗥𝗚𝗘𝗧* ⌘',
        '',
        `> ✦ *Track:* ${title}`,
        `> ✦ *Target:* +${target}`,
        '> ✦ *Status:* Establishing VoIP connection...'
      ].join('\n')
    )

    const media = coerceCallMedia(filePath, { forceVideo: isVideo })
    const call = await voip.call(
      target,
      media,
      hasVideoMedia(media) ? resolution : undefined,
      { loop, autoEndCall: !loop, autoDowngrade: false }
    )

    const session = {
      chat: m.chat,
      target,
      conn,
      file: filePath,
      title,
      isVideo: hasVideoMedia(media),
      statusKey,
      closed: false,
      timer: null
    }
    waSessions.set(m.chat, session)
    cleanupLater(filePath)

    attachCallEvents(call, { conn, chat: m.chat })

    await edit(
      [
        '⌘ *𝗡𝗢𝗪 𝗦𝗧𝗥𝗘𝗔𝗠𝗜𝗡𝗚* ⌘',
        '',
        `> ◈ *Track:* ${title}`,
        `> ◈ *Target:* +${target}`,
        `> ◈ *Mode:* ${hasVideoMedia(media) ? `Video (${resolution})` : 'Audio Stream'}`,
        `> ◈ *Loop:* ${loop ? 'Enabled' : 'Disabled'}`,
        '',
        `▷ _Use *${usedPrefix}stop* to end the stream._`
      ].join('\n')
    )
  } catch (err) {
    logger.warn(`[playcall] ${err?.message || err}`)
    if (downloaded?.file) safeUnlink(downloaded.file)
    await edit(`〘 ✕ 〙 *Stream Failed*\n▷ ${err?.message || formatVoipError(err)}`)
  }
}

export default async function handler(m, extra = {}) {
  const cmd = String(extra.command || '').toLowerCase()
  const text = String(extra.text ?? m.text ?? m.body ?? '').trim()

  if (cmd === 'stop') {
    const ended = await destroyWaSession(m.chat, 'stopped')
    if (ended) {
      return m.reply('〘 ✓ 〙 *Playback Stopped*\n▷ Ended media stream and terminated the call.')
    }
    const count = await hangupCalls().catch(() => 0)
    return m.reply(
      count
        ? `〘 ✓ 〙 *Calls Terminated*\n▷ Successfully ended *${count}* active call(s).`
        : '〘 ✕ 〙 *No Active Session*\n▷ There are currently no active call streams to stop.'
    )
  }

  if (cmd === 'calls' || cmd === 'voiplist') {
    try {
      requireVoip()
      const calls = listCalls()
      if (!calls.length) {
        return m.reply('〘 ◈ 〙 *No Active Calls*\n▷ There are currently no ongoing VoIP streams.')
      }
      return m.reply(
        [
          '⌘ *𝗔𝗖𝗧𝗜𝗩𝗘 𝗩𝗢𝗜𝗣 𝗦𝗧𝗥𝗘𝗔𝗠𝗦* ⌘',
          '',
          ...calls.map((c, i) => `> ◈ *${i + 1}.* \`${c.target || '-'}\` • _ID: ${c.callId || '-'}_`)
        ].join('\n')
      )
    } catch (err) {
      return m.reply(`〘 ✕ 〙 *VoIP Error*\n▷ ${formatVoipError(err)}`)
    }
  }

  return handlePlay(m, { ...extra, text })
}

handler.command = ['play', 'p', 'callyt', 'stop', 'calls', 'voiplist']
handler.tags = ['Music', 'downloader']
handler.help = ['play <query or url> [--video] [720p] [--loop]', 'stop', 'calls']