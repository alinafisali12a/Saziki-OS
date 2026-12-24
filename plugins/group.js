import {
  requireGroup,
  requireAdmin,
  requireBotAdmin,
  extractTargets,
  toUserJid,
  displayNum,
  parseBool,
  participantJids,
  adminJids
} from '../lib/group-tools.js'
import { addLog } from '../lib/moderation.js'

const usage = (prefix, cmd, example) => `Contoh: ${prefix}${cmd} ${example}`

const updateMembers = async (conn, m, targets, action, okText) => {
  if (!targets.length) {
    await m.reply('Tag anggota, balas pesan, atau masukkan nomor.')
    return
  }
  try {
    const result = await conn.groupParticipantsUpdate(m.chat, targets, action)
    const status = Array.isArray(result)
      ? result.map((item) => `${displayNum(item.jid)}:${item.status}`).join(', ')
      : okText
    addLog(m.chat, { action: action.toUpperCase(), user: targets.map(displayNum).join(', ') })
    await m.reply(status || okText)
  } catch (err) {
    await m.reply(`Aksi gagal: ${err.message}`)
  }
}

let handler = async (m, { conn, command, args, usedPrefix, isOwner: owner }) => {
  if (!(await requireGroup(m))) return

  const metadata = await conn.getGroupMetadata(m.chat, true).catch(() => null)
  if (!metadata) {
    await m.reply('Gagal mengambil data grup.')
    return
  }
  m.groupMetadata = metadata

  switch (command) {
    case 'kick':
    case 'remove': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      await updateMembers(conn, m, extractTargets(m, args), 'remove', 'Anggota dikeluarkan.')
      break
    }
    case 'add': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      const target = toUserJid(args[0])
      if (!target) {
        await m.reply(usage(usedPrefix, 'add', '6281234567890'))
        return
      }
      await updateMembers(conn, m, [target], 'add', 'Permintaan tambah dikirim.')
      break
    }
    case 'promote': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      await updateMembers(conn, m, extractTargets(m, args), 'promote', 'Anggota dijadikan admin.')
      break
    }
    case 'demote': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      await updateMembers(conn, m, extractTargets(m, args), 'demote', 'Admin diturunkan.')
      break
    }
    case 'tagall':
    case 'hidetag': {
      if (!(await requireAdmin(m, owner))) return
      const reason = args.join(' ') || (command === 'hidetag' ? '' : 'Perhatian')
      const mentions = participantJids(metadata)
      const visible = command === 'tagall'
        ? [`*${reason || 'Tag all'}*`, '', ...mentions.map((jid) => `@${displayNum(jid)}`)].join('\n')
        : (reason || ' ')
      await conn.sendMessage(m.chat, { text: visible, mentions }, { quoted: m.raw })
      break
    }
    case 'admins':
    case 'groupadmins': {
      const admins = adminJids(metadata)
      await conn.sendMessage(m.chat, {
        text: ['*Admin Grup*', '', ...admins.map((jid) => `- @${displayNum(jid)}`)].join('\n'),
        mentions: admins
      }, { quoted: m.raw })
      break
    }
    case 'members':
    case 'groupmembers': {
      const members = participantJids(metadata)
      await conn.sendMessage(m.chat, {
        text: [`*Anggota (${members.length})*`, '', ...members.slice(0, 50).map((jid) => `- @${displayNum(jid)}`)].join('\n'),
        mentions: members.slice(0, 50)
      }, { quoted: m.raw })
      break
    }
    case 'link':
    case 'groupinvite': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      try {
        const code = await conn.groupInviteCode(m.chat)
        await m.reply(`https://chat.whatsapp.com/${code}`)
      } catch (err) {
        await m.reply(`Gagal mengambil tautan: ${err.message}`)
      }
      break
    }
    case 'revoke':
    case 'grouprevoke': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      try {
        const code = await conn.groupRevokeInvite(m.chat)
        addLog(m.chat, { action: 'REVOKE LINK' })
        await m.reply(`Tautan baru: https://chat.whatsapp.com/${code}`)
      } catch (err) {
        await m.reply(`Gagal reset tautan: ${err.message}`)
      }
      break
    }
    case 'jid':
    case 'groupjid': {
      await m.reply(m.chat)
      break
    }
    case 'setname':
    case 'groupsubject': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      const name = args.join(' ').trim()
      if (!name) {
        await m.reply(usage(usedPrefix, command, 'Nama Baru'))
        return
      }
      try {
        await conn.groupUpdateSubject(m.chat, name)
        addLog(m.chat, { action: 'SET NAME', detail: name })
        await m.reply('Nama grup diperbarui.')
      } catch (err) {
        await m.reply(`Gagal ganti nama: ${err.message}`)
      }
      break
    }
    case 'setdesc':
    case 'groupdesc': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      const description = args.join(' ').trim()
      try {
        await conn.groupUpdateDescription(m.chat, description)
        addLog(m.chat, { action: 'SET DESC' })
        await m.reply('Deskripsi grup diperbarui.')
      } catch (err) {
        await m.reply(`Gagal ganti deskripsi: ${err.message}`)
      }
      break
    }
    case 'setpic':
    case 'grouppic': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      const quoted = m.quoted
      if (!quoted || !/imageMessage/.test(quoted.mtype || '')) {
        await m.reply(`Balas gambar dengan ${usedPrefix}${command}`)
        return
      }
      try {
        const buffer = await quoted.download()
        if (!buffer) throw new Error('Gagal unduh gambar.')
        await conn.updateProfilePicture(m.chat, buffer)
        addLog(m.chat, { action: 'SET PIC' })
        await m.reply('Foto grup diperbarui.')
      } catch (err) {
        await m.reply(`Gagal ganti foto: ${err.message}`)
      }
      break
    }
    case 'open': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      try {
        await conn.groupSettingUpdate(m.chat, 'not_announcement')
        addLog(m.chat, { action: 'OPEN' })
        await m.reply('Grup dibuka untuk semua anggota.')
      } catch (err) {
        await m.reply(`Gagal membuka grup: ${err.message}`)
      }
      break
    }
    case 'close': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      try {
        await conn.groupSettingUpdate(m.chat, 'announcement')
        addLog(m.chat, { action: 'CLOSE' })
        await m.reply('Grup ditutup, hanya admin yang dapat mengirim pesan.')
      } catch (err) {
        await m.reply(`Gagal menutup grup: ${err.message}`)
      }
      break
    }
    case 'groupannounce': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      const value = parseBool(args[0])
      if (value == null) {
        await m.reply(usage(usedPrefix, command, 'on/off'))
        return
      }
      await conn.groupSettingUpdate(m.chat, value ? 'announcement' : 'not_announcement')
      await m.reply(`Mode admin-only: ${value ? 'on' : 'off'}`)
      break
    }
    case 'groupedit': {
      if (!(await requireAdmin(m, owner))) return
      if (!(await requireBotAdmin(m))) return
      const value = parseBool(args[0])
      if (value == null) {
        await m.reply(usage(usedPrefix, command, 'on/off'))
        return
      }
      await conn.groupSettingUpdate(m.chat, value ? 'unlocked' : 'locked')
      await m.reply(`Edit info oleh anggota: ${value ? 'on' : 'off'}`)
      break
    }
    case 'groupinfo': {
      const admins = adminJids(metadata)
      const lines = [
        `*${metadata.subject || 'Grup'}*`,
        `JID: ${m.chat}`,
        `Anggota: ${participantJids(metadata).length}`,
        `Admin: ${admins.length}`,
        metadata.desc ? `Desc: ${String(metadata.desc).slice(0, 300)}` : null,
        `Bot admin: ${m.botIsAdmin ? 'ya' : 'tidak'}`
      ]
      await m.reply(lines.filter(Boolean).join('\n'))
      break
    }
    case 'delete':
    case 'del': {
      if (!(await requireAdmin(m, owner))) return
      const quoted = m.quoted
      if (!quoted?.key) {
        await m.reply('Balas pesan yang ingin dihapus.')
        return
      }
      try {
        await conn.sendMessage(m.chat, { delete: quoted.key })
      } catch (err) {
        await m.reply(`Gagal hapus: ${err.message}`)
      }
      break
    }
  }
}

handler.help = [
  'kick', 'add', 'promote', 'demote', 'tagall', 'hidetag',
  'admins', 'members', 'link', 'revoke', 'jid',
  'setname', 'setdesc', 'setpic', 'open', 'close', 'groupinfo', 'delete'
]
handler.tags = ['group']
handler.command = [
  'kick', 'remove', 'add', 'promote', 'demote',
  'tagall', 'hidetag', 'admins', 'groupadmins', 'members', 'groupmembers',
  'link', 'groupinvite', 'revoke', 'grouprevoke', 'jid', 'groupjid',
  'setname', 'groupsubject', 'setdesc', 'groupdesc', 'setpic', 'grouppic',
  'open', 'close', 'groupannounce', 'groupedit', 'groupinfo', 'delete', 'del'
]
handler.group = true
handler.description = 'Manajemen grup (admin/owner)'

export default handler
