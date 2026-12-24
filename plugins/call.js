import {
  requireVoip,
  attachCallEvents,
  formatVoipError,
  hangupCalls,
  listCalls,
  findCalls,
  coerceCallMedia,
  hasVideoMedia,
  incomingCalls,
  saveVideoBuffer,
  VIDEO_RESOLUTIONS
} from '../lib/voip.js'

const RESOLUTIONS = new Set(VIDEO_RESOLUTIONS)
const OPTION_FLAGS = new Set(['loop', 'noend', 'keep', 'nodowngrade', 'downgrade', 'video', 'audio'])

const usage = (prefix) => [
  '⌘ *𝗩𝗢𝗜𝗣 𝗖𝗔𝗟𝗟 𝗦𝗬𝗦𝗧𝗘𝗠* ⌘',
  '',
  `> ◈ *${prefix}call* <number> [media] [options]`,
  `> ◈ *${prefix}callmany* <num1,num2> [media] [options]`,
  `> ◈ *${prefix}voipend* [number]`,
  `> ◈ *${prefix}voiplist*`,
  `> ◈ *${prefix}voipsilent*`,
  `> ◈ *${prefix}voipreact* <emoji>`,
  `> ◈ *${prefix}voipvideo*`,
  `> ◈ *${prefix}voipaccept* / *${prefix}voipreject*`,
  '',
  '✦ *𝗠𝗘𝗗𝗜𝗔 & 𝗢𝗣𝗧𝗜𝗢𝗡𝗦*',
  '> • *Media:* `silence`, file path, URL, or comma-separated playlist.',
  '> • *Video:* `.mp4/.mov/.webm/.mkv` URL/path, or reply to a video.',
  '> • *Flags:* `loop`, `noend`, `nodowngrade`, `video`',
  '> • *Quality:* `240p` • `360p` • `480p` • `720p` • `1080p`',
  '',
  '✦ *𝗘𝗫𝗔𝗠𝗣𝗟𝗘𝗦*',
  `▷ _${prefix}call 212600000000 silence_`,
  `▷ _${prefix}call 212600000000 ./clip.mp4 720p loop_`,
  `▷ _${prefix}call 212600000000 https://example.com/clip.mp4 720p_`
].join('\n')

const normalizeNumber = (input) => {
  if (!input) return null
  const raw = String(input).trim()
  if (raw.includes('@')) {
    const digits = raw.split('@')[0].replace(/\D/g, '')
    return digits || null
  }
  const digits = raw.replace(/\D/g, '')
  return digits || null
}

const resolveTarget = (m, token) => {
  if (m.mentionedJid?.[0]) return normalizeNumber(m.mentionedJid[0])
  if (token) return normalizeNumber(token)
  return null
}

const quotedIsVideo = (quoted) => {
  const type = quoted?.mtype || ''
  return /videoMessage/i.test(type)
}

const quotedIsAudio = (quoted) => {
  const type = quoted?.mtype || ''
  return /audioMessage/i.test(type)
}

const quotedExt = (quoted) => {
  const type = quoted?.mtype || ''
  if (/videoMessage/i.test(type)) return '.mp4'
  if (/audioMessage/i.test(type)) return '.audio'
  return '.bin'
}

const parseMediaAndOptions = (tokens, extras = {}) => {
  const options = {
    loop: false,
    autoEndCall: true,
    autoDowngrade: false
  }
  let resolution
  let forceVideo = Boolean(extras.forceVideo)
  const mediaParts = []

  for (const token of tokens) {
    const raw = String(token).trim()
    if (!raw) continue
    const lower = raw.toLowerCase()
    if (RESOLUTIONS.has(lower)) {
      resolution = lower
      forceVideo = true
      continue
    }
    if (lower === 'loop') {
      options.loop = true
      continue
    }
    if (lower === 'noend' || lower === 'keep') {
      options.autoEndCall = false
      continue
    }
    if (lower === 'nodowngrade') {
      options.autoDowngrade = false
      continue
    }
    if (lower === 'downgrade') {
      options.autoDowngrade = true
      continue
    }
    if (lower === 'video') {
      forceVideo = true
      continue
    }
    if (lower === 'audio') {
      forceVideo = false
      continue
    }
    if (OPTION_FLAGS.has(lower)) continue
    mediaParts.push(raw)
  }

  let media = extras.quotedMedia || 'silence'
  if (mediaParts.length === 1) {
    const raw = mediaParts[0]
    media = raw.includes(',')
      ? raw.split(',').map((item) => item.trim()).filter(Boolean)
      : raw
  } else if (mediaParts.length > 1) {
    media = mediaParts.flatMap((item) =>
      String(item).split(',').map((part) => part.trim()).filter(Boolean)
    )
  }

  media = coerceCallMedia(media, { forceVideo })
  if (hasVideoMedia(media) && !resolution) resolution = '720p'
  return { media, resolution, options, forceVideo }
}

const describeMedia = (media) => {
  if (Array.isArray(media)) {
    return media.map((item) => describeMedia(item)).join(', ')
  }
  if (media && typeof media === 'object') {
    if (media.video) return `video:${media.video}`
    if (media.audio) return `audio:${media.audio}`
  }
  return String(media)
}

const describeCall = (call, index) => {
  const target = call.target || '-'
  const id = call.callId || '-'
  return `> ◈ *${index + 1}.* \`${target}\` • _ID: ${id}_`
}

const pickCall = (target) => {
  const selected = findCalls(target)
  if (!selected.length) return null
  return selected[0]
}

const resolveQuotedMedia = async (m) => {
  const quoted = m.quoted
  if (!quoted || !quoted.mtype) return null
  if (!quotedIsVideo(quoted) && !quotedIsAudio(quoted)) return null
  const buffer = await quoted.download()
  if (!buffer) throw new Error('Failed to download the quoted media file.')
  const filePath = saveVideoBuffer(buffer, quotedExt(quoted))
  if (quotedIsVideo(quoted)) return { video: filePath }
  return { audio: filePath }
}

const placeCall = async (m, conn, target, media, resolution, options) => {
  const voip = requireVoip()
  const payload = coerceCallMedia(media, { forceVideo: hasVideoMedia(media) })
  const call = await voip.call(target, payload, resolution, options)
  attachCallEvents(call, { conn, chat: m.chat })
  return call
}

const replyError = async (m, err) => {
  await m.reply(`〘 ✕ 〙 *VoIP Error*\n▷ ${formatVoipError(err)}`)
}

let handler = async (m, { conn, command, args, usedPrefix }) => {
  switch (command) {
    case 'call':
    case 'voipcall': {
      const hasMention = Boolean(m.mentionedJid?.[0])
      const numberToken = hasMention ? null : args[0]
      const rest = hasMention ? args : args.slice(1)
      const target = resolveTarget(m, numberToken)
      if (!target) {
        await m.reply(usage(usedPrefix))
        return
      }

      let quotedMedia = null
      try {
        quotedMedia = await resolveQuotedMedia(m)
      } catch (err) {
        await replyError(m, err)
        return
      }

      const { media, resolution, options } = parseMediaAndOptions(rest, {
        quotedMedia,
        forceVideo: Boolean(quotedMedia?.video)
      })

      const isVideo = hasVideoMedia(media)
      await m.reply(
        [
          '⌘ *𝗗𝗜𝗔𝗟𝗜𝗡𝗚 𝗧𝗔𝗥𝗚𝗘𝗧* ⌘',
          '',
          `> ✦ *Target:* +${target}`,
          `> ✦ *Stream:* ${isVideo ? 'Video Call' : 'Voice Call'}`,
          resolution ? `> ✦ *Quality:* ${resolution}` : null,
          `> ✦ *Auto-Downgrade:* ${options.autoDowngrade ? 'Enabled' : 'Disabled'}`,
          options.loop ? '> ✦ *Loop Mode:* Enabled' : null
        ]
          .filter(Boolean)
          .join('\n')
      )
      try {
        await placeCall(m, conn, target, media, resolution, options)
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'callmany':
    case 'voipmany': {
      if (!args[0]) {
        await m.reply(
          [
            '⌘ *𝗕𝗔𝗧𝗖𝗛 𝗖𝗔𝗟𝗟 𝗨𝗦𝗔𝗚𝗘* ⌘',
            '',
            `> ▷ *Command:* ${usedPrefix}callmany <num1,num2> [media] [quality]`,
            `> ▷ *Example:* ${usedPrefix}callmany 2126xxxx,2126xxxx ./clip.mp4 720p`
          ].join('\n')
        )
        return
      }
      const targets = args[0]
        .split(',')
        .map((item) => normalizeNumber(item))
        .filter(Boolean)
      if (!targets.length) {
        await m.reply('〘 ✕ 〙 *Invalid Input*\n▷ Please provide valid phone numbers separated by commas.')
        return
      }

      let quotedMedia = null
      try {
        quotedMedia = await resolveQuotedMedia(m)
      } catch (err) {
        await replyError(m, err)
        return
      }

      const { media, resolution, options } = parseMediaAndOptions(args.slice(1), {
        quotedMedia,
        forceVideo: Boolean(quotedMedia?.video)
      })

      const isVideo = hasVideoMedia(media)
      await m.reply(
        [
          '⌘ *𝗕𝗔𝗧𝗖𝗛 𝗗𝗜𝗔𝗟𝗜𝗡𝗚* ⌘',
          '',
          `> ✦ *Targets:* ${targets.length} Numbers`,
          `> ✦ *Stream:* ${isVideo ? 'Video Call' : 'Voice Call'}`,
          resolution ? `> ✦ *Quality:* ${resolution}` : null
        ]
          .filter(Boolean)
          .join('\n')
      )
      try {
        const voip = requireVoip()
        const payload = coerceCallMedia(media, { forceVideo: isVideo })
        const results = await voip.callMany(targets, payload, resolution, options)
        const lines = ['⌘ *𝗕𝗔𝗧𝗖𝗛 𝗖𝗔𝗟𝗟 𝗥𝗘𝗣𝗢𝗥𝗧* ⌘', '']
        for (const item of results) {
          if (item.call) {
            attachCallEvents(item.call, { conn, chat: m.chat })
            lines.push(`> ◈ \`${item.jid}\` • *Ringing ✓*`)
          } else {
            lines.push(`> ◈ \`${item.jid}\` • *Failed:* _${formatVoipError(item.error)}_`)
          }
        }
        await m.reply(lines.join('\n'))
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'voipend':
    case 'hangup':
    case 'endcall': {
      try {
        requireVoip()
        const target = args[0] ? normalizeNumber(args[0]) || args[0] : null
        const count = await hangupCalls(target)
        if (!count) {
          await m.reply(
            target
              ? '〘 ✕ 〙 *No Matching Call*\n▷ Could not find an active call for that target.'
              : '〘 ✕ 〙 *No Active Calls*\n▷ There are currently no ongoing calls to terminate.'
          )
          return
        }
        await m.reply(`〘 ✓ 〙 *Call Terminated*\n▷ Successfully ended *${count}* active call(s).`)
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'voiplist': {
      try {
        requireVoip()
        const calls = listCalls()
        if (!calls.length) {
          await m.reply('〘 ◈ 〙 *No Active Calls*\n▷ There are currently no ongoing VoIP sessions.')
          return
        }
        await m.reply(['⌘ *𝗔𝗖𝗧𝗜𝗩𝗘 𝗩𝗢𝗜𝗣 𝗖𝗔𝗟𝗟𝗦* ⌘', '', ...calls.map(describeCall)].join('\n'))
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'voipsilent': {
      try {
        const call = pickCall(args[0])
        if (!call) {
          await m.reply('〘 ✕ 〙 *No Active Call*\n▷ Start a call first before toggling mute.')
          return
        }
        const silenced = await call.silent()
        await m.reply(
          silenced
            ? '〘 🔇 〙 *Call Muted*\n▷ Audio transmission has been silenced.'
            : '〘 🔊 〙 *Call Unmuted*\n▷ Audio transmission has been restored.'
        )
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'voipreact': {
      try {
        const call = pickCall(null)
        if (!call) {
          await m.reply('〘 ✕ 〙 *No Active Call*\n▷ There is no ongoing call to react to.')
          return
        }
        const emoji = args[0]
        if (!emoji) {
          await m.reply(`〘 ◈ 〙 *Missing Emoji*\n▷ _Example: ${usedPrefix}voipreact 🔥_`)
          return
        }
        const ok = call.react(emoji)
        await m.reply(
          ok
            ? `〘 ✓ 〙 *Reaction Sent*\n▷ Sent ${emoji} to the active call.`
            : '〘 ✕ 〙 *Reaction Failed*\n▷ Could not send reaction to the call.'
        )
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'voipvideo':
    case 'voipupgrade': {
      try {
        const call = pickCall(args[0])
        if (!call) {
          await m.reply('〘 ✕ 〙 *No Active Call*\n▷ There is no ongoing call to upgrade.')
          return
        }
        await call.upgradeToVideo()
        await m.reply('〘 🎥 〙 *Upgrading Stream*\n▷ Switching active call to video mode...')
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'voipaccept': {
      try {
        const voip = requireVoip()
        await voip.listen()
        const incoming = incomingCalls(voip)
        if (!incoming.length) {
          await m.reply('〘 ✕ 〙 *No Incoming Call*\n▷ There are no pending calls to accept.')
          return
        }
        const info = incoming[0]
        let quotedMedia = null
        try {
          quotedMedia = await resolveQuotedMedia(m)
        } catch (err) {
          await replyError(m, err)
          return
        }
        const { media, resolution, options } = parseMediaAndOptions(args, {
          quotedMedia,
          forceVideo: Boolean(quotedMedia?.video)
        })
        const payload = coerceCallMedia(media, { forceVideo: hasVideoMedia(media) })
        const call = await voip.accept(info.callId, payload, resolution, options)
        attachCallEvents(call, { conn, chat: m.chat })
        await m.reply(`〘 ✓ 〙 *Call Accepted*\n▷ Connected with \`${info.jid || info.peerJid || info.from || 'Unknown'}\`.`)
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    case 'voipreject': {
      try {
        const voip = requireVoip()
        await voip.listen()
        const incoming = incomingCalls(voip)
        if (!incoming.length) {
          await m.reply('〘 ✕ 〙 *No Incoming Call*\n▷ There are no pending calls to reject.')
          return
        }
        const info = incoming[0]
        await voip.reject(info.callId)
        await m.reply('〘 ✓ 〙 *Call Rejected*\n▷ Incoming call has been declined.')
      } catch (err) {
        await replyError(m, err)
      }
      break
    }

    default:
      await m.reply(usage(usedPrefix))
  }
}

handler.help = ['call', 'voipend', 'voiplist']
handler.tags = ['owner']
handler.command = [
  'call',
  'voipcall',
  'callmany',
  'voipmany',
  'voipend',
  'hangup',
  'endcall',
  'voiplist',
  'voipsilent',
  'voipreact',
  'voipvideo',
  'voipupgrade',
  'voipaccept',
  'voipreject'
]
handler.owner = true

export default handler