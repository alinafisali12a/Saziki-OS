/**
 * plugins/rewards.js
 * Missions + redeem codes that give limit and/or premium to the user who completes them.
 *
 * USERS
 *   .missions                     list open missions
 *   .submit <id> [answer/proof]   complete a mission  (alias: .claim)
 *   .redeem <CODE>                use a code
 *
 * OWNER
 *   .mission add <type> <reward> [winners:N] [exp:7d] | <title> [| answer1/answer2]
 *   .mission list | del <id> | on <id> | off <id> | pending | approve <n> | reject <n>
 *   .gencode <reward> [uses:N] [count:N] [exp:7d] [code:NAME] [note...]
 *   .gencode list | info <CODE> | del <CODE> | on <CODE> | off <CODE>
 *
 * Reward format: limit=50   prem=3d   coins=500   limit=50,prem=3d,coins=200   (prem accepts 12h, 7d, 1w, 1mo, perm)
 * Mission types: claim (just claim), answer (auto checked), proof (owner approves)
 */
import config from '../config.js'
import limitPremium from '../lib/limitPremium.js'
import rewards from '../lib/rewards.js'

const ok = (t) => `〘 ✓ 〙 *${t}*`
const err = (t) => `〘 ✕ 〙 *${t}*`
const warn = (t) => `〘 ⚠ 〙 *${t}*`
const hint = (t) => `▷ _${t}_`
const sec = (t) => `✦ *${t}*`

const userKeyOf = (m) => {
  limitPremium.getUserProfile(m, m.pushName)
  return limitPremium.resolveCanonicalKey({ pn: m.senderPn, lid: m.senderLid, sender: m.sender })
}

const ownerJids = () => (config.ownerNumbers || []).map((n) => `${String(n).replace(/\D/g, '')}@s.whatsapp.net`)

const statusLine = (s) =>
  `> ✦ *Tier:* ${s.tier}\n> ✦ *Limit:* ${s.isUnlimited ? 'Unlimited' : `${s.limit} / ${s.maxDaily}`}` +
  (s.isPremium && !s.isPermanent && s.expiresIn !== 'None' ? `\n> ✦ *Premium left:* ${s.expiresIn}` : '')

// options like winners:5 exp:7d uses:10 count:3 code:NAME
export const extractOptions = (words) => {
  const opts = {}
  const rest = []
  for (const w of words) {
    const m = /^(winners|uses|count|exp|code):(.*)$/i.exec(w)
    if (m) opts[m[1].toLowerCase()] = m[2]
    else rest.push(w)
  }
  return { opts, rest }
}

const missionLine = (mi, userKey) => {
  const left = mi.maxWinners ? `${mi.maxWinners - rewards.missionWinners(mi)}/${mi.maxWinners} spots left` : 'open to all'
  const done = userKey && mi.doneBy[userKey] ? ' ✅ done' : ''
  const how = mi.type === 'claim' ? 'claim' : mi.type === 'answer' ? 'answer' : 'proof'
  return `> ✦ *#${mi.id}*${done} ${mi.title}\n>    🎁 ${rewards.rewardLabel(mi.reward)} • ${how} • ${left}`
}

// ───────────── user commands ─────────────
const showMissions = (m, p) => {
  const key = userKeyOf(m)
  const open = rewards.listMissions().filter((x) => rewards.missionOpen(x))
  if (!open.length) return m.reply(warn('No missions right now') + `\n${hint('Come back later, new missions are added often')}`)
  return m.reply(
    ['⌘ *MISSIONS* ⌘', '', ...open.map((x) => missionLine(x, key)), '', hint(`${p}submit <number> [answer]  to complete one`)].join('\n')
  )
}

const doSubmit = async (m, ctx, p) => {
  const [idRaw, ...rest] = ctx.args
  const id = Number(idRaw)
  if (!Number.isInteger(id)) return m.reply(warn('Mission number missing') + `\n> ◈ Example: ${p}submit 3 my answer\n${hint(`${p}missions shows the list`)}`)
  const key = userKeyOf(m)
  const res = rewards.submitMission(key, id, rest.join(' '), { jid: m.sender })
  if (!res.ok) return m.reply(err(res.message))
  if (res.done) {
    return m.reply([ok('MISSION COMPLETED'), '', `> ✦ *Mission:* ${res.mission.title}`, `> ✦ *Reward:* ${rewards.rewardLabel(res.mission.reward)}`, statusLine(res.summary)].join('\n'))
  }

  // proof: tell the owner (with the image if there is one)
  const sub = res.submission
  const caption = [`〘 📥 〙 *Mission proof #${sub.id}*`, `> ✦ *Mission #${res.mission.id}:* ${res.mission.title}`, `> ✦ *User:* ${m.pushName || 'User'} (+${key.replace(/^lid:/, '')})`, sub.text ? `> ✦ *Note:* ${sub.text}` : '', '', hint(`${p}mission approve ${sub.id}  |  ${p}mission reject ${sub.id}`)].filter(Boolean).join('\n')
  for (const jid of ownerJids()) {
    try {
      const holder = [m, m.quoted].find((h) => h && h.mtype === 'imageMessage' && typeof h.download === 'function')
      if (holder) await ctx.conn.sendMessage(jid, { image: await holder.download(), caption })
      else await ctx.conn.sendMessage(jid, { text: caption })
    } catch {}
  }
  return m.reply(ok('PROOF SENT') + `\n> ◈ The owner will review it (#${sub.id}).\n${hint('You will get a message when it is reviewed')}`)
}

const doRedeem = (m, ctx, p) => {
  const code = ctx.args[0]
  if (!code) return m.reply(warn('Code missing') + `\n> ◈ Example: ${p}redeem ABCD-1234`)
  const res = rewards.redeemCode(userKeyOf(m), code)
  if (!res.ok) return m.reply(err(res.message))
  return m.reply([ok('CODE REDEEMED'), '', `> ✦ *Reward:* ${rewards.rewardLabel(res.reward)}`, statusLine(res.summary)].join('\n'))
}

// ───────────── owner: missions ─────────────
const missionAdmin = async (m, ctx, p) => {
  const sub = String(ctx.args[0] || '').toLowerCase()
  const arg = ctx.args[1]

  if (sub === 'add') {
    const parts = ctx.args.slice(1).join(' ').split('|').map((x) => x.trim())
    const { opts, rest } = extractOptions(parts[0].split(/\s+/).filter(Boolean))
    const type = String(rest[0] || '').toLowerCase()
    const reward = rewards.parseReward(rest.slice(1).join(','))
    const title = parts[1]
    const answers = (parts[2] || '').split('/').map((x) => x.trim()).filter(Boolean)
    if (!['claim', 'answer', 'proof'].includes(type) || !reward || !title || (type === 'answer' && !answers.length)) {
      return m.reply(
        [
          err('Invalid syntax'), '',
          `> ◈ ${p}mission add claim limit=20 | Join our channel, then claim`,
          `> ◈ ${p}mission add answer prem=1d | Capital of Morocco? | Rabat`,
          `> ◈ ${p}mission add proof limit=100,prem=3d winners:10 exp:7d | Follow us, send a screenshot`
        ].join('\n')
      )
    }
    const expiresAt = opts.exp ? rewards.parseExpiry(opts.exp) : null
    if (opts.exp && !expiresAt) return m.reply(err('Invalid exp') + `\n${hint('Use 12h, 7d, 2w ...')}`)
    const mi = rewards.createMission({ title, type, reward, answers, maxWinners: Number(opts.winners) || 0, expiresAt, by: m.pushName })
    return m.reply([ok(`MISSION #${mi.id} CREATED`), '', missionLine(mi)].join('\n'))
  }

  if (sub === 'list') {
    const all = rewards.listMissions()
    if (!all.length) return m.reply(warn('No missions'))
    return m.reply(['⌘ *ALL MISSIONS* ⌘', '', ...all.map((x) => `${missionLine(x)}\n>    ${x.active ? 'on' : 'off'}${rewards.missionOpen(x) ? '' : ' (closed)'}`)].join('\n'))
  }
  if (sub === 'del') return m.reply(rewards.deleteMission(arg) ? ok(`Mission #${arg} deleted`) : err('Mission not found'))
  if (sub === 'on' || sub === 'off') return m.reply(rewards.setMissionActive(arg, sub === 'on') ? ok(`Mission #${arg} ${sub}`) : err('Mission not found'))

  if (sub === 'pending') {
    const list = rewards.listPending()
    if (!list.length) return m.reply(ok('Nothing waiting for review'))
    return m.reply(['⌘ *PENDING PROOFS* ⌘', '', ...list.map((s) => `> ✦ *#${s.id}* mission ${s.missionId} • +${s.userKey.replace(/^lid:/, '')}${s.text ? `\n>    ${s.text.slice(0, 80)}` : ''}`), '', hint(`${p}mission approve <n>  |  ${p}mission reject <n>`)].join('\n'))
  }

  if (sub === 'approve' || sub === 'reject') {
    const res = rewards.reviewSubmission(arg, sub === 'approve')
    if (!res.ok) return m.reply(err(res.message))
    try {
      if (res.submission.jid) {
        await ctx.conn.sendMessage(res.submission.jid, {
          text: res.approved
            ? [ok('MISSION APPROVED'), '', `> ✦ *Mission:* ${res.mission.title}`, `> ✦ *Reward:* ${rewards.rewardLabel(res.mission.reward)}`, statusLine(res.summary)].join('\n')
            : err('Mission proof rejected') + `\n> ◈ ${res.mission?.title || ''}\n${hint('You can send a better proof')}`
        })
      }
    } catch {}
    return m.reply(ok(res.approved ? `Approved #${arg}, reward given` : `Rejected #${arg}`))
  }

  return m.reply(
    [
      '⌘ *MISSION ADMIN* ⌘', '',
      sec('CREATE'),
      `> ◈ ${p}mission add <claim|answer|proof> <reward> [winners:N] [exp:7d] | <title> [| answers a/b]`, '',
      sec('MANAGE'),
      `> ◈ ${p}mission list | del <id> | on <id> | off <id>`,
      `> ◈ ${p}mission pending | approve <n> | reject <n>`, '',
      sec('REWARD'),
      '> ◈ limit=50   prem=3d   coins=500   limit=50,coins=200',
      hint('winners:N limits how many users can win; without it everybody can')
    ].join('\n')
  )
}

// ───────────── owner: codes ─────────────
const codeLine = (c) => {
  const uses = rewards.codeUses(c)
  return `> ✦ \`${c.code}\` → ${rewards.rewardLabel(c.reward)}\n>    used ${uses}/${c.maxUses || '∞'}${c.active ? '' : ' • off'}${c.expiresAt && Date.now() >= c.expiresAt ? ' • expired' : ''}`
}

const codeAdmin = async (m, ctx, p) => {
  const sub = String(ctx.args[0] || '').toLowerCase()
  const arg = ctx.args[1]

  if (sub === 'list') {
    const all = rewards.listCodes()
    if (!all.length) return m.reply(warn('No codes'))
    return m.reply(['⌘ *CODES* ⌘', '', ...all.slice(-30).map(codeLine)].join('\n'))
  }
  if (sub === 'info') {
    const c = rewards.getCode(arg)
    if (!c) return m.reply(err('Code not found'))
    const who = Object.keys(c.usedBy).slice(-10).map((k) => `> ◈ +${k.replace(/^lid:/, '')}`)
    return m.reply([codeLine(c), c.note ? `>    note: ${c.note}` : '', who.length ? '\n✦ *LAST USERS*' : '', ...who].filter((x) => x !== '').join('\n'))
  }
  if (sub === 'del') return m.reply(rewards.deleteCode(arg) ? ok('Code deleted') : err('Code not found'))
  if (sub === 'on' || sub === 'off') return m.reply(rewards.setCodeActive(arg, sub === 'on') ? ok(`Code ${sub}`) : err('Code not found'))

  const { opts, rest } = extractOptions(ctx.args)
  const reward = rewards.parseReward(rest[0])
  if (!reward) {
    return m.reply(
      [
        '⌘ *CODES* ⌘', '',
        sec('CREATE'),
        `> ◈ ${p}gencode limit=50                    (1 user, 1 time)`,
        `> ◈ ${p}gencode prem=3d uses:10             (first 10 users)`,
        `> ◈ ${p}gencode limit=20 uses:0 exp:2d      (everybody, once each, for 2 days)`,
        `> ◈ ${p}gencode prem=7d count:5             (5 different single-use codes)`,
        `> ◈ ${p}gencode limit=30 code:WELCOME uses:100 note for the contest`, '',
        sec('MANAGE'),
        `> ◈ ${p}gencode list | info <CODE> | del <CODE> | on <CODE> | off <CODE>`, '',
        hint('uses:N = how many different users may redeem. uses:0 = unlimited users. Each user can use a code only once.')
      ].join('\n')
    )
  }
  const expiresAt = opts.exp ? rewards.parseExpiry(opts.exp) : null
  if (opts.exp && !expiresAt) return m.reply(err('Invalid exp') + `\n${hint('Use 12h, 7d, 2w ...')}`)
  const maxUses = opts.uses !== undefined ? Number(opts.uses) : 1
  if (!Number.isInteger(maxUses) || maxUses < 0) return m.reply(err('uses must be 0 or a positive number'))
  const count = Math.min(20, Math.max(1, Number(opts.count) || 1))
  if (count > 1 && opts.code) return m.reply(err('count cannot be used with a custom code'))
  const note = rest.slice(1).join(' ')

  const made = []
  try {
    for (let i = 0; i < count; i++) made.push(rewards.createCode({ reward, maxUses, expiresAt, custom: opts.code || '', note, by: m.pushName }))
  } catch (e) {
    return m.reply(err(e.message))
  }
  rewards.flush()
  return m.reply(
    [
      ok(count > 1 ? `${count} CODES CREATED` : 'CODE CREATED'), '',
      ...made.map((c) => `> ✦ \`${c.code}\``),
      '',
      `> ◈ *Reward:* ${rewards.rewardLabel(reward)}`,
      `> ◈ *Users allowed:* ${maxUses || 'unlimited'} (once each)`,
      expiresAt ? `> ◈ *Expires:* ${limitPremium.formatDuration(expiresAt - Date.now())}` : '',
      '', hint(`Users redeem with ${p}redeem <CODE>`)
    ].filter(Boolean).join('\n')
  )
}

// ───────────── handler ─────────────
const handler = async (m, ctx) => {
  const p = ctx.usedPrefix || '.'
  const cmd = String(ctx.command || '').toLowerCase()
  const args = Array.isArray(ctx.args) ? ctx.args.map(String) : []
  const c = { ...ctx, args }

  try {
    if (['missions', 'quests'].includes(cmd)) return await showMissions(m, p)
    if (['submit', 'claim'].includes(cmd)) return await doSubmit(m, c, p)
    if (cmd === 'redeem') return await doRedeem(m, c, p)

    if (!ctx.isOwner) return m.reply(err('Owner only'))
    if (['mission', 'addmission'].includes(cmd)) return await missionAdmin(m, c, p)
    if (['gencode', 'codes', 'newcode'].includes(cmd)) return await codeAdmin(m, c, p)
  } catch (e) {
    return m.reply(err('Rewards error') + `\n> ◈ ${String(e?.message || e).slice(0, 200)}`)
  }
}

handler.help = ['missions', 'submit <id> [answer]', 'redeem <code>', 'mission (owner)', 'gencode (owner)']
handler.tags = ['main']
handler.command = ['missions', 'quests', 'submit', 'claim', 'redeem', 'mission', 'addmission', 'gencode', 'codes', 'newcode']
handler.cooldown = 2000

export default handler
