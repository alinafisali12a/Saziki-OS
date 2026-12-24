import { getSettings, setSetting, toggleSetting } from '../lib/settings.js'
import {
  requireGroup,
  requireAdmin,
  requireBotAdmin,
  extractTargets,
  displayNum,
  parseDuration,
  parseClock,
  formatWhen
} from '../lib/group-tools.js'
import {
  addWarning,
  getWarnings,
  resetWarnings,
  muteUser,
  unmuteUser,
  isMuted,
  setLock,
  clearLock,
  getLock,
  setSchedule,
  clearSchedule,
  getSchedule,
  formatLogs
} from '../lib/moderation.js'

const TOGGLES = {
  antilink: 'antiLink',
  antispam: 'antiSpam',
  antiflood: 'antiFlood',
  antibot: 'antiBot',
  antibadword: 'antiBadword',
  antitag: 'antiTag',
  antisticker: 'antiSticker',
  antimedia: 'antiMedia',
  antivoice: 'antiVoice',
  anticall: 'antiCall',
  welcome: 'welcome',
  goodbye: 'goodbye',
  antidelete: 'antiDelete',
  antidemote: 'antiDemote',
  antipromote: 'antiPromote',
  antigroupedit: 'antiGroupEdit',
  antispamcall: 'antiSpamCall'
}

const applyToggle = (key, mode, groupId) => {
  if (mode === 'on' || mode === '1' || mode === 'true') return setSetting(key, true, groupId)
  if (mode === 'off' || mode === '0' || mode === 'false') return setSetting(key, false, groupId)
  return toggleSetting(key, groupId)
}

let handler = async (m, { conn, command, args, usedPrefix, isOwner: owner }) => {
  if (!(await requireGroup(m))) return
  if (!(await requireAdmin(m, owner))) return

  if (TOGGLES[command]) {
    const key = TOGGLES[command]
    const value = applyToggle(key, (args[0] || '').toLowerCase(), m.chat)
    await m.reply(`${command} : ${value ? 'on' : 'off'}`)
    return
  }

  switch (command) {
    case 'settings':
    case 'security': {
      const s = getSettings(m.chat)
      const lines = [
        '*Pengaturan Keamanan*',
        '',
        `Welcome        : ${s.welcome ? 'on' : 'off'}`,
        `Goodbye        : ${s.goodbye ? 'on' : 'off'}`,
        `AntiLink       : ${s.antiLink ? 'on' : 'off'}`,
        `AntiSpam       : ${s.antiSpam ? 'on' : 'off'}`,
        `AntiFlood      : ${s.antiFlood ? 'on' : 'off'}`,
        `AntiBot        : ${s.antiBot ? 'on' : 'off'}`,
        `AntiBadword    : ${s.antiBadword ? 'on' : 'off'}`,
        `AntiTag        : ${s.antiTag ? 'on' : 'off'}`,
        `AntiSticker    : ${s.antiSticker ? 'on' : 'off'}`,
        `AntiMedia      : ${s.antiMedia ? 'on' : 'off'}`,
        `AntiVoice      : ${s.antiVoice ? 'on' : 'off'}`,
        `AntiCall       : ${s.antiCall ? 'on' : 'off'}`,
        `AntiDelete     : ${s.antiDelete ? 'on' : 'off'}`,
        `AntiDemote     : ${s.antiDemote ? 'on' : 'off'}`,
        `AntiPromote    : ${s.antiPromote ? 'on' : 'off'}`,
        `AntiGroupEdit  : ${s.antiGroupEdit ? 'on' : 'off'}`,
        `AntiSpamCall   : ${s.antiSpamCall ? 'on' : 'off'}`,
        `Monitor        : ${s.monitor ? 'on' : 'off'}`,
        `Warn limit     : ${s.warnLimit || 3}`
      ]
      await m.reply(lines.join('\n'))
      break
    }
    case 'warn': {
      const target = extractTargets(m, args)[0]
      if (!target) {
        await m.reply(`Tag user.\nContoh: ${usedPrefix}warn @user`)
        return
      }
      const count = addWarning(m.chat, target, args.slice(1).join(' ') || 'manual')
      await m.reply(`${displayNum(target)} sekarang punya ${count} peringatan.`)
      break
    }
    case 'warnings': {
      const target = extractTargets(m, args)[0] || m.quoted?.sender || m.sender
      const count = getWarnings(m.chat, target)
      await m.reply(`${displayNum(target)} : ${count} peringatan.`)
      break
    }
    case 'resetwarn': {
      const target = extractTargets(m, args)[0]
      if (!target) {
        await m.reply(`Tag user.\nContoh: ${usedPrefix}resetwarn @user`)
        return
      }
      resetWarnings(m.chat, target)
      await m.reply(`Peringatan ${displayNum(target)} direset.`)
      break
    }
    case 'mute': {
      const target = extractTargets(m, args)[0]
      if (!target) {
        await m.reply(`Tag user.\nContoh: ${usedPrefix}mute @user 10m`)
        return
      }
      const duration = parseDuration(args.find((item) => parseDuration(item))) || 0
      muteUser(m.chat, target, duration)
      await m.reply(`${displayNum(target)} di-mute${duration ? ` ${Math.round(duration / 60000)}m` : ''}.`)
      break
    }
    case 'unmute': {
      const target = extractTargets(m, args)[0]
      if (!target) {
        await m.reply(`Tag user.\nContoh: ${usedPrefix}unmute @user`)
        return
      }
      unmuteUser(m.chat, target)
      await m.reply(`${displayNum(target)} unmute.`)
      break
    }
    case 'lock': {
      if (!(await requireBotAdmin(m))) return
      const duration = parseDuration(args[0])
      const until = duration ? Date.now() + duration : 0
      try {
        await conn.groupSettingUpdate(m.chat, 'announcement')
        setLock(m.chat, until, 'manual')
        await m.reply(until ? `Grup dikunci sampai ${formatWhen(until)}.` : 'Grup dikunci.')
      } catch (err) {
        await m.reply(`Gagal lock: ${err.message}`)
      }
      break
    }
    case 'unlock': {
      if (!(await requireBotAdmin(m))) return
      try {
        await conn.groupSettingUpdate(m.chat, 'not_announcement')
        clearLock(m.chat)
        await m.reply('Grup dibuka.')
      } catch (err) {
        await m.reply(`Gagal unlock: ${err.message}`)
      }
      break
    }
    case 'schedulelock': {
      const clock = parseClock(args[0])
      if (!clock) {
        await m.reply(`Contoh: ${usedPrefix}schedulelock 22:00`)
        return
      }
      setSchedule(m.chat, clock, 'lock')
      await m.reply(`Jadwal lock: ${clock} (tersimpan, survive reboot).`)
      break
    }
    case 'scheduleunlock': {
      const clock = parseClock(args[0])
      if (!clock) {
        await m.reply(`Contoh: ${usedPrefix}scheduleunlock 06:00`)
        return
      }
      setSchedule(m.chat, clock, 'unlock')
      await m.reply(`Jadwal unlock: ${clock}.`)
      break
    }
    case 'clearschedule': {
      clearSchedule(m.chat)
      await m.reply('Jadwal lock dihapus.')
      break
    }
    case 'lockstatus': {
      const lock = getLock(m.chat)
      const schedule = getSchedule(m.chat)
      await m.reply([
        '*Lock Status*',
        lock ? `Lock: ${lock.until ? formatWhen(lock.until) : 'permanent'}` : 'Lock: off',
        schedule ? `Jadwal: ${schedule.mode} ${schedule.time}` : 'Jadwal: -'
      ].join('\n'))
      break
    }
    case 'logs':
    case 'grouplogs': {
      await m.reply(formatLogs(m.chat, 15))
      break
    }
    case 'muted': {
      const target = extractTargets(m, args)[0]
      if (!target) {
        await m.reply('Tag user untuk cek mute.')
        return
      }
      await m.reply(`${displayNum(target)} mute: ${isMuted(m.chat, target) ? 'ya' : 'tidak'}`)
      break
    }
  }
}

handler.help = [
  'antilink', 'antispam', 'welcome', 'settings',
  'warn', 'mute', 'lock', 'schedulelock', 'logs'
]
handler.tags = ['group']
handler.command = [
  ...Object.keys(TOGGLES),
  'settings', 'security',
  'warn', 'warnings', 'resetwarn',
  'mute', 'unmute', 'muted',
  'lock', 'unlock', 'schedulelock', 'scheduleunlock', 'clearschedule', 'lockstatus',
  'logs', 'grouplogs'
]
handler.group = true
handler.description = 'Proteksi grup, warn/mute, lock terjadwal, dan log keamanan'

export default handler
