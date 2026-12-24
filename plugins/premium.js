import limitPremium from '../lib/limitPremium.js'

const buildQuotaBar = (current, max, slots = 10) => {
  if (!Number.isFinite(current)) return '▰'.repeat(slots) + ' ∞'
  const ratio = max > 0 ? Math.min(1, Math.max(0, current / max)) : 0
  const filled = Math.round(ratio * slots)
  const pct = Math.round(ratio * 100)
  return '▰'.repeat(filled) + '▱'.repeat(slots - filled) + ` ${pct}%`
}

const formatDisplayId = (id) => {
  if (!id) return 'Unknown'
  if (String(id).startsWith('lid:')) return `LID (${id.slice(4)})`
  return `+${id}`
}

export default async function handler(m, { conn, args, usedPrefix, command, isOwner }) {
  const cmd = command.toLowerCase()

  // 1. User Status Command: .limit / .mylevel / .quota / .checkprem
  if (['limit', 'mylevel', 'quota', 'tier', 'checkprem'].includes(cmd)) {
    let targetKey = null
    if (args[0] || m.mentionedJid?.length || m.quoted) {
      targetKey = await limitPremium.resolveTargetIdentity(conn, m, args[0])
    }

    const summary = targetKey
      ? limitPremium.getStatusSummary(targetKey, false)
      : limitPremium.getStatusSummary(m, isOwner)

    const limitDisplay = summary.isUnlimited
      ? '∞ Unlimited'
      : `${summary.limit} / ${summary.maxDaily}`

    const bar = buildQuotaBar(summary.limit, summary.maxDaily)

    return m.reply(
      [
        '⌘ *𝗦𝗔𝗭𝗜𝗞𝗜 𝗔𝗖𝗖𝗢𝗨𝗡𝗧 𝗦𝗧𝗔𝗧𝗨𝗦* ⌘',
        '',
        `> ✦ *User:* ${summary.name}`,
        `> ✦ *Identity:* \`${formatDisplayId(summary.id)}\``,
        `> ✦ *Account Tier:* ${summary.tier}`,
        `> ✦ *Daily Quota:* ${limitDisplay}`,
        `> ✦ *Quota Bar:* ${bar}`,
        `> ✦ *Total Used:* ${summary.totalUsed} Commands`,
        `> ✦ *Premium Expiry:* ${summary.expiresIn}`,
        `> ✦ *Next Quota Reset:* ${summary.resetIn}`,
        '',
        '▷ _Premium members enjoy unlimited command execution._'
      ].join('\n')
    )
  }

  // 2. List Active Premium Users: .listprem / .premlist
  if (['listprem', 'premlist', 'vip'].includes(cmd)) {
    const list = limitPremium.listPremiumUsers()
    if (!list.length) {
      return m.reply(
        '〘 ◈ 〙 *No Premium Members*\n▷ _There are currently no active premium subscriptions._'
      )
    }

    const rows = list.map(
      (u, idx) =>
        `> ◈ *${idx + 1}.* \`${formatDisplayId(u.id)}\` (${u.name}) • *${u.expiresIn}*`
    )

    return m.reply(
      [
        '⌘ *𝗔𝗖𝗧𝗜𝗩𝗘 𝗣𝗥𝗘𝗠𝗜𝗨𝗠 𝗠𝗘𝗠𝗕𝗘𝗥𝗦* ⌘',
        '',
        `> ✦ *Total Active:* ${list.length} Users`,
        '',
        ...rows,
        '',
        `▷ _Use *${usedPrefix}limit* to view your personal tier details._`
      ].join('\n')
    )
  }

  // Owner-Only Enforcement for Administrative Commands
  if (!isOwner) {
    return m.reply('〘 ✕ 〙 *Owner Only*\n▷ _This management command is restricted to the bot owner._')
  }

  // 3. Add Limit: .addlimit <@user|number> <amount>
  if (['addlimit', 'givelimit'].includes(cmd)) {
    const amountArg = m.mentionedJid?.length || m.quoted ? args[args.length - 1] : args[1]
    const userArg = m.mentionedJid?.length || m.quoted ? null : args[0]
    const target = await limitPremium.resolveTargetIdentity(conn, m, userArg)
    const amount = Number(amountArg)

    if (!target || !Number.isFinite(amount) || amount === 0) {
      return m.reply(
        [
          '〘 ✕ 〙 *Invalid Syntax*',
          '',
          `> ◈ *Usage:* ${usedPrefix}${cmd} <number|@tag> <amount>`,
          `> ◈ *Example:* ${usedPrefix}${cmd} 212600000000 50`
        ].join('\n')
      )
    }

    const updated = limitPremium.addLimit(target, amount)
    return m.reply(
      [
        '〘 ✓ 〙 *𝗟𝗜𝗠𝗜𝗧 𝗨𝗣𝗗𝗔𝗧𝗘𝗗*',
        '',
        `> ✦ *Target:* \`${formatDisplayId(updated.id)}\``,
        `> ✦ *Added:* ${amount > 0 ? `+${amount}` : amount} Limits`,
        `> ✦ *New Balance:* ${updated.limit} Limits`,
        '',
        '▷ _Balance saved to persistent storage._'
      ].join('\n')
    )
  }

  // 4. Set Exact Limit: .setlimit <@user|number> <amount>
  if (cmd === 'setlimit') {
    const amountArg = m.mentionedJid?.length || m.quoted ? args[args.length - 1] : args[1]
    const userArg = m.mentionedJid?.length || m.quoted ? null : args[0]
    const target = await limitPremium.resolveTargetIdentity(conn, m, userArg)
    const amount = Number(amountArg)

    if (!target || !Number.isFinite(amount) || amount < 0) {
      return m.reply(
        [
          '〘 ✕ 〙 *Invalid Syntax*',
          '',
          `> ◈ *Usage:* ${usedPrefix}${cmd} <number|@tag> <amount>`,
          `> ◈ *Example:* ${usedPrefix}${cmd} 212600000000 100`
        ].join('\n')
      )
    }

    const updated = limitPremium.setLimit(target, amount)
    return m.reply(
      [
        '〘 ✓ 〙 *𝗟𝗜𝗠𝗜𝗧 𝗦𝗘𝗧*',
        '',
        `> ✦ *Target:* \`${formatDisplayId(updated.id)}\``,
        `> ✦ *New Balance:* ${updated.limit} Limits`
      ].join('\n')
    )
  }

  // 5. Reset Limit: .resetlimit [all | @user | number]
  if (cmd === 'resetlimit') {
    const first = String(args[0] || '').toLowerCase()
    if (!args[0] && !m.mentionedJid?.length && !m.quoted) {
      return m.reply(
        `〘 ⚠ 〙 *Specify who*\n▷ _Usage: ${usedPrefix}resetlimit <@user|number>, or ${usedPrefix}resetlimit all to reset everybody._`
      )
    }
    if (first === 'all') {
      const count = limitPremium.resetLimits(null)
      return m.reply(
        [
          '〘 ✓ 〙 *𝗚𝗟𝗢𝗕𝗔𝗟 𝗟𝗜𝗠𝗜𝗧 𝗥𝗘𝗦𝗘𝗧*',
          '',
          `> ✦ *Reset Accounts:* ${count} Users`,
          '',
          '▷ _All users have been restored to their default daily quota._'
        ].join('\n')
      )
    }

    const target = await limitPremium.resolveTargetIdentity(conn, m, args[0])
    if (!target) {
      return m.reply(`〘 ✕ 〙 *Invalid Target*\n▷ _Usage: ${usedPrefix}resetlimit <all|@user|number>_`)
    }
    limitPremium.resetLimits(target)
    return m.reply(
      `〘 ✓ 〙 *User Limit Reset*\n▷ Restored default daily quota for \`${formatDisplayId(target)}\`.`
    )
  }

  // 6. Grant / Extend Premium: .addprem <@user|number> <duration>
  if (['addprem', 'prem', 'grantprem', 'extendprem'].includes(cmd)) {
    const hasTagOrQuote = Boolean(m.mentionedJid?.length || m.quoted)
    const durationArg = hasTagOrQuote
      ? args.filter((a) => !a.startsWith('@')).join('') || '30d'
      : args.slice(1).join('') || '30d'
    const userArg = hasTagOrQuote ? null : args[0]

    const target = await limitPremium.resolveTargetIdentity(conn, m, userArg)
    if (!target) {
      return m.reply(
        [
          '〘 ✕ 〙 *Missing Target or Duration*',
          '',
          `> ◈ *Usage:* ${usedPrefix}${cmd} <number|@tag> <duration>`,
          `> ◈ *Durations:* \`7d\`, \`30d\`, \`12h\`, \`1y\`, \`perm\``,
          `> ◈ *Example:* ${usedPrefix}${cmd} 212600000000 30d`
        ].join('\n')
      )
    }

    const res = limitPremium.grantPremium(target, durationArg, m.pushName || 'Owner')
    if (!res) {
      return m.reply(
        '〘 ✕ 〙 *Invalid Duration Format*\n▷ _Use formats like `7d`, `30d`, `12h`, `2w`, or `perm`._'
      )
    }

    const summary = limitPremium.getStatusSummary(target, false)
    return m.reply(
      [
        '〘 ✓ 〙 *𝗣𝗥𝗘𝗠𝗜𝗨𝗠 𝗔𝗖𝗧𝗜𝗩𝗔𝗧𝗘𝗗*',
        '',
        `> ✦ *Target:* \`${formatDisplayId(res.user.id)}\``,
        `> ✦ *Added Duration:* ${res.duration.label}`,
        `> ✦ *Tier:* ${summary.tier}`,
        `> ✦ *Expires In:* ${summary.expiresIn}`,
        '',
        '▷ _Premium privileges are active immediately across main and sub-bots._'
      ].join('\n')
    )
  }

  // 7. Revoke Premium: .delprem <@user|number>
  if (['delprem', 'unprem', 'revokeprem', 'removeprem'].includes(cmd)) {
    const userArg = m.mentionedJid?.length || m.quoted ? null : args[0]
    const target = await limitPremium.resolveTargetIdentity(conn, m, userArg)
    if (!target) {
      return m.reply(
        `〘 ✕ 〙 *Missing Target*\n▷ _Usage: ${usedPrefix}${cmd} <number|@tag|reply>_`
      )
    }

    const updated = limitPremium.revokePremium(target)
    return m.reply(
      [
        '〘 ✓ 〙 *𝗣𝗥𝗘𝗠𝗜𝗨𝗠 𝗥𝗘𝗩𝗢𝗞𝗘𝗗*',
        '',
        `> ✦ *Target:* \`${formatDisplayId(updated.id)}\``,
        '> ✦ *New Tier:* Standard',
        `> ✦ *Remaining Limit:* ${updated.limit}`
      ].join('\n')
    )
  }
}

handler.help = [
  'limit',
  'listprem',
  'addlimit <user> <amount>',
  'setlimit <user> <amount>',
  'resetlimit [all|user]',
  'addprem <user> <7d|30d|perm>',
  'delprem <user>'
]
handler.tags = ['main', 'owner']
handler.command = [
  'limit',
  'mylevel',
  'quota',
  'tier',
  'checkprem',
  'listprem',
  'premlist',
  'vip',
  'addlimit',
  'givelimit',
  'setlimit',
  'resetlimit',
  'addprem',
  'prem',
  'grantprem',
  'extendprem',
  'delprem',
  'unprem',
  'revokeprem',
  'removeprem'
]