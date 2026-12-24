import { getStore } from '../lib/store.js'
import { getSettings, setSetting } from '../lib/settings.js'
import {
  toUserJid,
  displayNum,
  parseBool,
  inviteCode,
  participantJids,
  adminJids
} from '../lib/group-tools.js'
import { setMonitor, isMonitored, listMonitors, addLog } from '../lib/moderation.js'

const resolveGroup = (m, args) => {
  if (m.isGroup) return m.chat
  const maybe = args[0]
  if (maybe && String(maybe).endsWith('@g.us')) return maybe
  return null
}

const fetchGroups = async (conn) => {
  if (typeof conn.groupFetchAllParticipating === 'function') {
    return conn.groupFetchAllParticipating()
  }
  return getStore()?.groupMetadata || {}
}

let handler = async (m, { conn, command, args, usedPrefix, text }) => {
  switch (command) {
    case 'groups': {
      try {
        const groups = await fetchGroups(conn)
        const list = Object.values(groups || {})
        if (!list.length) {
          await m.reply('Bot belum ada di grup, atau metadata belum tersinkron.')
          return
        }
        const lines = [`*Grup (${list.length})*`, '']
        list.slice(0, 40).forEach((g, i) => {
          lines.push(`${i + 1}. ${g.subject || '-'} (${g.id})`)
        })
        await m.reply(lines.join('\n'))
      } catch (err) {
        await m.reply(`Gagal daftar grup: ${err.message}`)
      }
      break
    }
    case 'groupcreate': {
      const name = args.join(' ').trim()
      if (!name) {
        await m.reply(`Contoh: ${usedPrefix}groupcreate Saziki Community`)
        return
      }
      try {
        const result = await conn.groupCreate(name, [m.sender])
        await m.reply(`Grup dibuat: ${result.subject || name}\n${result.id}`)
      } catch (err) {
        await m.reply(`Gagal buat grup: ${err.message}`)
      }
      break
    }
    case 'groupmonitor': {
      const groupId = resolveGroup(m, args)
      const mode = parseBool(m.isGroup ? args[0] : args[1])
      if (!groupId || mode == null) {
        await m.reply(`Contoh: ${usedPrefix}groupmonitor on`)
        return
      }
      setMonitor(groupId, mode)
      setSetting('monitor', mode, groupId)
      await m.reply(`Monitor ${groupId}: ${mode ? 'on' : 'off'}`)
      break
    }
    case 'monitorlist': {
      const ids = listMonitors()
      if (!ids.length) {
        await m.reply('Tidak ada grup yang dimonitor.')
        return
      }
      const meta = getStore()?.groupMetadata || {}
      await m.reply(['*Monitor List*', '', ...ids.map((id) => `- ${meta[id]?.subject || id}`)].join('\n'))
      break
    }
    case 'userjid': {
      const jid = toUserJid(args[0] || m.quoted?.sender)
      if (!jid) {
        await m.reply(`Contoh: ${usedPrefix}userjid 6281234567890`)
        return
      }
      await m.reply(jid)
      break
    }
    case 'grouplink': {
      const groupId = args[0] && args[0].endsWith('@g.us') ? args[0] : resolveGroup(m, args)
      if (!groupId) {
        await m.reply(`Contoh: ${usedPrefix}grouplink 120xxx@g.us`)
        return
      }
      try {
        const code = await conn.groupInviteCode(groupId)
        await m.reply(`https://chat.whatsapp.com/${code}`)
      } catch (err) {
        await m.reply(`Gagal ambil tautan: ${err.message}`)
      }
      break
    }
    case 'join': {
      const code = inviteCode(args[0] || text)
      if (!code) {
        await m.reply(`Contoh: ${usedPrefix}join https://chat.whatsapp.com/xxxx`)
        return
      }
      try {
        const jid = await conn.groupAcceptInvite(code)
        await m.reply(`Bergabung: ${jid || code}`)
      } catch (err) {
        await m.reply(`Gagal join: ${err.message}`)
      }
      break
    }
    case 'leavegroup': {
      const groupId = resolveGroup(m, args) || (args[0]?.endsWith('@g.us') ? args[0] : null)
      if (!groupId) {
        await m.reply('Gunakan di dalam grup, atau kirim JID grup.')
        return
      }
      try {
        await conn.groupLeave(groupId)
        if (m.chat !== groupId) await m.reply(`Keluar dari ${groupId}`)
      } catch (err) {
        await m.reply(`Gagal keluar: ${err.message}`)
      }
      break
    }
    case 'owneradmin': {
      if (!m.isGroup) {
        await m.reply('Gunakan perintah ini di dalam grup.')
        return
      }
      if (!m.botIsAdmin) {
        await m.reply('Jadikan bot sebagai admin grup terlebih dahulu.')
        return
      }
      try {
        await conn.groupParticipantsUpdate(m.chat, [m.sender], 'promote')
        addLog(m.chat, { action: 'OWNER ADMIN', user: displayNum(m.sender) })
        await m.reply('Owner dijadikan admin grup.')
      } catch (err) {
        await m.reply(`Gagal promote owner: ${err.message}`)
      }
      break
    }
    case 'groupbroadcast': {
      const message = args.join(' ').trim()
      if (!message) {
        await m.reply(`Contoh: ${usedPrefix}groupbroadcast Pengumuman owner`)
        return
      }
      try {
        const groups = await fetchGroups(conn)
        const ids = Object.keys(groups || {})
        let ok = 0
        let fail = 0
        for (const id of ids) {
          const settings = getSettings(id)
          if (settings.monitor === false && !isMonitored(id) && ids.length > 15) continue
          try {
            await conn.sendMessage(id, { text: `*Broadcast Owner*\n\n${message}` })
            ok++
          } catch {
            fail++
          }
        }
        await m.reply(`Broadcast selesai. Sukses: ${ok}, gagal: ${fail}`)
      } catch (err) {
        await m.reply(`Broadcast gagal: ${err.message}`)
      }
      break
    }
    case 'ogroupinfo': {
      const groupId = resolveGroup(m, args)
      if (!groupId) {
        await m.reply('Gunakan di grup atau kirim JID.')
        return
      }
      try {
        const metadata = await conn.getGroupMetadata(groupId, true)
        await m.reply([
          `*${metadata.subject}*`,
          groupId,
          `Anggota: ${participantJids(metadata).length}`,
          `Admin: ${adminJids(metadata).length}`,
          metadata.desc ? String(metadata.desc).slice(0, 300) : null
        ].filter(Boolean).join('\n'))
      } catch (err) {
        await m.reply(`Gagal info: ${err.message}`)
      }
      break
    }
  }
}

handler.help = ['groups', 'groupcreate', 'groupmonitor', 'monitorlist', 'join', 'leavegroup', 'groupbroadcast']
handler.tags = ['owner']
handler.command = [
  'groups',
  'groupcreate',
  'groupmonitor',
  'monitorlist',
  'userjid',
  'grouplink',
  'join',
  'leavegroup',
  'owneradmin',
  'groupbroadcast',
  'ogroupinfo'
]
handler.owner = true
handler.description = 'Manajemen grup tingkat owner'

export default handler
