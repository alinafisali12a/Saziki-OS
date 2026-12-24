/**
 * plugins/economy.js
 * Coin economy. Users earn coins, play games, send coins and buy limit / premium in the store.
 *
 * USERS
 *   .balance (.bal .wallet)        wallet, bank, streak, limit
 *   .daily                         daily reward with a streak bonus
 *   .work  .fish  .mine            earn coins (cooldowns)
 *   .coinflip <bet|all> <heads|tails>   (.cf)
 *   .slots <bet|all>
 *   .give <@user|number> <amount>  (.pay)    5% tax, daily cap, new accounts blocked
 *   .deposit <n|all> (.dep)  .withdraw <n|all> (.wd)
 *   .rob <@user|number>            (off by default)
 *   .store                         what you can buy       (.ecoshop .market)
 *   .buy <item>                    e.g. .buy limit20
 *   .settitle <text>               after buying the title item
 *   .leaderboard (.lb .top)
 *
 * OWNER  .eco help
 */
import limitPremium from '../lib/limitPremium.js'
import eco from '../lib/economy.js'

const ok = (t) => `〘 ✓ 〙 *${t}*`
const err = (t) => `〘 ✕ 〙 *${t}*`
const warn = (t) => `〘 ⚠ 〙 *${t}*`
const hint = (t) => `▷ _${t}_`
const sec = (t) => `✦ *${t}*`
const F = eco.fmt

const userKeyOf = (m) => {
  limitPremium.getUserProfile(m, m.pushName)
  return limitPremium.resolveCanonicalKey({ pn: m.senderPn, lid: m.senderLid, sender: m.sender })
}

const shortNum = (key) => `+${String(key).replace(/^lid:/, '')}`
const displayName = (x) => `${x.title ? `[${x.title}] ` : ''}${x.name || shortNum(x.key)}`

const fail = (m, res) => m.reply(res.reason === 'cooldown' ? warn('Cooldown') + `\n> ◈ ${res.message}` : err(res.message || 'Not possible'))

const targetAndAmount = async (m, ctx) => {
  const { args, conn } = ctx
  const hasTag = Boolean(m.mentionedJid?.length || m.quoted)
  const userArg = hasTag ? null : args[0]
  const amountArg = hasTag ? args[args.length - 1] : args[1]
  const target = await limitPremium.resolveTargetIdentity(conn, m, userArg)
  return { target, amountArg }
}

// ───────────── user commands ─────────────
const cmdBalance = (m, key, p) => {
  const u = eco.getUser(key)
  const s = limitPremium.getStatusSummary(m, false)
  return m.reply(
    [
      '⌘ *WALLET* ⌘', '',
      `> ✦ *User:* ${u.title ? `[${u.title}] ` : ''}${m.pushName || 'User'}`,
      `> ✦ *Wallet:* ${F(u.coins)}`,
      `> ✦ *Bank:* ${F(u.bank)}`,
      `> ✦ *Streak:* ${u.streak} day(s)`,
      `> ✦ *Tier:* ${s.tier}`,
      `> ✦ *Limit:* ${s.isUnlimited ? 'Unlimited' : `${s.limit} / ${s.maxDaily}`}`,
      '', hint(`${p}daily • ${p}work • ${p}store`)
    ].join('\n')
  )
}

const cmdDaily = (m, key) => {
  const r = eco.claimDaily(key)
  if (!r.ok) return fail(m, r)
  return m.reply([ok('DAILY REWARD'), '', `> ✦ *Received:* ${F(r.amount)}`, `> ✦ *Streak:* ${r.streak} day(s)`, `> ✦ *Balance:* ${F(r.balance)}`, '', hint('Come back within 48 hours to keep your streak')].join('\n'))
}

const cmdJob = (m, key, kind) => {
  const r = { work: eco.doWork, fish: eco.doFish, mine: eco.doMine }[kind](key)
  if (!r.ok) return fail(m, r)
  const verb = { work: 'You', fish: 'You caught', mine: 'You found' }[kind]
  const line = kind === 'work' ? `${verb} ${r.text}.` : `${verb} ${r.text}.`
  return m.reply([r.amount > 0 ? ok(kind.toUpperCase()) : warn(kind.toUpperCase()), '', `> ◈ ${line}`, `> ✦ *Earned:* ${F(r.amount)}`, `> ✦ *Balance:* ${F(r.balance)}`].join('\n'))
}

const cmdCoinflip = (m, key, ctx, p) => {
  const [bet, side] = ctx.args
  if (!bet || !side || !/^(h|t)/i.test(side)) return m.reply(warn('Usage') + `\n> ◈ ${p}coinflip 100 heads`)
  const r = eco.coinflip(key, String(bet).toLowerCase(), side)
  if (!r.ok) return fail(m, r)
  return m.reply([r.win ? ok('YOU WON') : err('YOU LOST'), '', `> ◈ *You picked:* ${r.pick}`, `> ◈ *Result:* ${r.result}`, `> ✦ *${r.win ? 'Won' : 'Lost'}:* ${F(r.bet)}`, `> ✦ *Balance:* ${F(r.balance)}`].join('\n'))
}

const cmdSlots = (m, key, ctx, p) => {
  if (!ctx.args[0]) return m.reply(warn('Usage') + `\n> ◈ ${p}slots 100`)
  const r = eco.slots(key, String(ctx.args[0]).toLowerCase())
  if (!r.ok) return fail(m, r)
  return m.reply(
    [`🎰 ${r.reels.join(' | ')} 🎰`, '', r.net > 0 ? ok(`YOU WON ${F(r.net)}`) : r.net === 0 ? warn('YOU GOT YOUR BET BACK') : err(`YOU LOST ${F(-r.net)}`), `> ✦ *Balance:* ${F(r.balance)}`].join('\n')
  )
}

const cmdGive = async (m, key, ctx, p) => {
  const { target, amountArg } = await targetAndAmount(m, ctx)
  if (!target || !Number.isFinite(Number(amountArg))) return m.reply(warn('Usage') + `\n> ◈ ${p}give @user 100\n> ◈ ${p}give 212600000000 100`)
  const r = eco.give(key, limitPremium.resolveCanonicalKey({ sender: target }) || target, Number(amountArg))
  if (!r.ok) return fail(m, r)
  return m.reply([ok('TRANSFER DONE'), '', `> ✦ *Sent:* ${F(r.amount)}`, `> ✦ *Tax:* ${F(r.tax)}`, `> ✦ *They received:* ${F(r.received)}`, `> ✦ *Your balance:* ${F(r.balance)}`].join('\n'))
}

const cmdBank = (m, key, kind, ctx, p) => {
  const arg = String(ctx.args[0] || '').toLowerCase()
  if (!arg) return m.reply(warn('Usage') + `\n> ◈ ${p}${kind === 'deposit' ? 'deposit' : 'withdraw'} 100  |  all`)
  const r = kind === 'deposit' ? eco.deposit(key, arg) : eco.withdraw(key, arg)
  if (!r.ok) return fail(m, r)
  return m.reply([ok(kind === 'deposit' ? 'DEPOSITED' : 'WITHDRAWN'), '', `> ✦ *Amount:* ${F(r.amount)}`, `> ✦ *Wallet:* ${F(r.wallet)}`, `> ✦ *Bank:* ${F(r.bank)}`, ...(kind === 'deposit' ? ['', hint('Money in the bank cannot be robbed')] : [])].join('\n'))
}

const cmdRob = async (m, key, ctx, p) => {
  const hasTag = Boolean(m.mentionedJid?.length || m.quoted)
  const target = await limitPremium.resolveTargetIdentity(ctx.conn, m, hasTag ? null : ctx.args[0])
  if (!target) return m.reply(warn('Usage') + `\n> ◈ ${p}rob @user`)
  const r = eco.rob(key, limitPremium.resolveCanonicalKey({ sender: target }) || target)
  if (!r.ok) return fail(m, r)
  return m.reply(r.success ? [ok('ROBBERY SUCCEEDED'), `> ✦ *Stolen:* ${F(r.amount)}`, `> ✦ *Balance:* ${F(r.balance)}`].join('\n') : [err('YOU GOT CAUGHT'), `> ✦ *Fine:* ${F(r.amount)}`, `> ✦ *Balance:* ${F(r.balance)}`].join('\n'))
}

const cmdStore = (m, key, p) => {
  const items = eco.shopItems()
  if (!items.length) return m.reply(warn('The store is empty'))
  const u = eco.getUser(key)
  return m.reply(
    ['⌘ *STORE* ⌘', '', `> ✦ *Your wallet:* ${F(u.coins)}`, '', ...items.map((i) => `> ✦ \`${i.id}\` ${i.name}\n>    ${F(i.price)}${i.dailyMax ? ` • max ${i.dailyMax}/day` : ''}`), '', hint(`${p}buy <item>   example: ${p}buy ${items[0].id}`)].join('\n')
  )
}

const cmdBuy = (m, key, ctx, p) => {
  const id = ctx.args[0]
  if (!id) return cmdStore(m, key, p)
  const r = eco.buy(key, id)
  if (!r.ok) return fail(m, r)
  const s = r.summary
  return m.reply(
    [ok('PURCHASE DONE'), '', `> ✦ *Item:* ${r.item.name}`, `> ✦ *Paid:* ${F(r.item.price)}`, `> ✦ *Balance:* ${F(r.balance)}`, `> ✦ *Tier:* ${s.tier}`, `> ✦ *Limit:* ${s.isUnlimited ? 'Unlimited' : `${s.limit} / ${s.maxDaily}`}`, ...(r.item.reward.titleToken ? ['', hint(`Now send: ${p}settitle <your title>`)] : [])].join('\n')
  )
}

const cmdSetTitle = (m, key, ctx) => {
  const r = eco.setTitle(key, ctx.args.join(' '))
  return r.ok ? m.reply(ok('TITLE SET') + `\n> ✦ ${r.title}`) : fail(m, r)
}

const cmdLeaderboard = (m) => {
  const top = eco.leaderboard(10)
  if (!top.length) return m.reply(warn('Nobody has coins yet'))
  const medals = ['🥇', '🥈', '🥉']
  return m.reply(['⌘ *RICHEST USERS* ⌘', '', ...top.map((x, i) => `> ${medals[i] || `${i + 1}.`} ${displayName(x)} — ${F(x.total)}`)].join('\n'))
}

// ───────────── owner: .eco ─────────────
const ecoHelp = (p) =>
  [
    '⌘ *ECONOMY ADMIN* ⌘', '',
    sec('COINS'),
    `> ◈ ${p}eco give <@user|number> <amount>`,
    `> ◈ ${p}eco take <@user|number> <amount>`,
    `> ◈ ${p}eco reset <@user|number>`, '',
    sec('SETTINGS'),
    `> ◈ ${p}eco params            (list all values)`,
    `> ◈ ${p}eco set daily.base 150`,
    `> ◈ ${p}eco price limit20 300  (store price)`,
    `> ◈ ${p}eco item <id> on|off`,
    `> ◈ ${p}eco game <slots|coinflip|rob|work|fish|mine|give> on|off`,
    `> ◈ ${p}eco defaults          (reset every setting)`, '',
    sec('INFO'),
    `> ◈ ${p}eco stats | log [n]`
  ].join('\n')

const flatten = (obj, prefix = '') =>
  Object.entries(obj).flatMap(([k, v]) => (v && typeof v === 'object' ? flatten(v, `${prefix}${k}.`) : [[`${prefix}${k}`, v]]))

const ecoAdmin = async (m, ctx, p) => {
  const sub = String(ctx.args[0] || '').toLowerCase()
  const rest = ctx.args.slice(1)
  const canon = (t) => limitPremium.resolveCanonicalKey({ sender: t }) || t

  if (['give', 'take', 'reset'].includes(sub)) {
    const hasTag = Boolean(m.mentionedJid?.length || m.quoted)
    const userArg = hasTag ? null : rest[0]
    const amountArg = sub === 'reset' ? 0 : hasTag ? rest[rest.length - 1] : rest[1]
    const target = await limitPremium.resolveTargetIdentity(ctx.conn, m, userArg)
    const amount = Number(amountArg)
    if (!target || (sub !== 'reset' && (!Number.isFinite(amount) || amount <= 0))) return m.reply(err('Invalid syntax') + `\n> ◈ ${p}eco ${sub} <@user|number>${sub === 'reset' ? '' : ' <amount>'}`)
    const key = canon(target)
    if (sub === 'give') return m.reply(ok('Coins given') + `\n> ✦ ${shortNum(key)} now has ${F(eco.addCoins(key, amount, 'owner_give'))}`)
    if (sub === 'take') { const took = eco.takeCoins(key, amount, 'owner_take'); return m.reply(ok('Coins taken') + `\n> ✦ Took ${F(took)} from ${shortNum(key)}`) }
    eco.resetUser(key)
    return m.reply(ok('Economy account reset') + `\n> ✦ ${shortNum(key)}`)
  }

  if (sub === 'params') {
    const lines = flatten(eco.settings()).filter(([k]) => !k.startsWith('shop.')).map(([k, v]) => `> ◈ ${k} = ${v}`)
    return m.reply(['⌘ *PARAMETERS* ⌘', '', ...lines, '', hint(`Change with ${p}eco set <name> <value>`)].join('\n'))
  }
  if (sub === 'set') {
    try { return m.reply(ok('Updated') + `\n> ✦ ${rest[0]} = ${eco.setSetting(rest[0], rest[1])}`) } catch (e) { return m.reply(err(e.message)) }
  }
  if (sub === 'price') {
    try { return m.reply(ok('Price updated') + `\n> ✦ ${rest[0]} = ${F(eco.setSetting(`shop.${rest[0]}.price`, rest[1]))}`) } catch (e) { return m.reply(err(e.message)) }
  }
  if (sub === 'item') {
    try { eco.setSetting(`shop.${rest[0]}.active`, rest[1] === 'on' ? 'true' : 'false'); return m.reply(ok(`Item ${rest[0]} ${rest[1] === 'on' ? 'on' : 'off'}`)) } catch (e) { return m.reply(err(e.message)) }
  }
  if (sub === 'game') {
    if (!['on', 'off'].includes(rest[1])) return m.reply(err('Use on or off'))
    try { eco.setSetting(`games.${rest[0]}`, rest[1] === 'on' ? 'true' : 'false'); return m.reply(ok(`${rest[0]} ${rest[1]}`)) } catch (e) { return m.reply(err(e.message)) }
  }
  if (sub === 'defaults') { eco.resetSettings(); return m.reply(ok('All settings are back to default')) }
  if (sub === 'stats') {
    const s = eco.stats()
    return m.reply(['⌘ *ECONOMY STATS* ⌘', '', `> ✦ *Accounts:* ${s.users}`, `> ✦ *Coins in circulation:* ${F(s.total)}`, `> ✦ *Average per account:* ${F(s.avg)}`, '', sec('TOP 5'), ...s.top.map((x, i) => `> ${i + 1}. ${displayName(x)} — ${F(x.total)}`)].join('\n'))
  }
  if (sub === 'log') {
    const rows = eco.recentLog(Math.min(30, Number(rest[0]) || 15))
    if (!rows.length) return m.reply(warn('Log is empty'))
    return m.reply(['⌘ *RECENT ACTIVITY* ⌘', '', ...rows.map((r) => `> ◈ ${new Date(r.t).toISOString().slice(5, 16).replace('T', ' ')} ${shortNum(r.k)} ${r.type} ${r.amount > 0 ? '+' : ''}${r.amount}`)].join('\n'))
  }
  return m.reply(ecoHelp(p))
}

// ───────────── handler ─────────────
const handler = async (m, ctx) => {
  const p = ctx.usedPrefix || '.'
  const cmd = String(ctx.command || '').toLowerCase()
  const c = { ...ctx, args: Array.isArray(ctx.args) ? ctx.args.map(String) : [] }
  try {
    if (cmd === 'eco') return ctx.isOwner ? await ecoAdmin(m, c, p) : m.reply(err('Owner only'))

    const key = userKeyOf(m)
    eco.touch(key, m.pushName)

    if (['balance', 'bal', 'wallet'].includes(cmd)) return cmdBalance(m, key, p)
    if (cmd === 'daily') return cmdDaily(m, key)
    if (['work', 'fish', 'mine'].includes(cmd)) return cmdJob(m, key, cmd)
    if (['coinflip', 'cf'].includes(cmd)) return cmdCoinflip(m, key, c, p)
    if (cmd === 'slots') return cmdSlots(m, key, c, p)
    if (['give', 'pay', 'transfer'].includes(cmd)) return await cmdGive(m, key, c, p)
    if (['deposit', 'dep'].includes(cmd)) return cmdBank(m, key, 'deposit', c, p)
    if (['withdraw', 'wd'].includes(cmd)) return cmdBank(m, key, 'withdraw', c, p)
    if (cmd === 'rob') return await cmdRob(m, key, c, p)
    if (['store', 'ecoshop', 'market'].includes(cmd)) return cmdStore(m, key, p)
    if (cmd === 'buy') return cmdBuy(m, key, c, p)
    if (cmd === 'settitle') return cmdSetTitle(m, key, c)
    if (['leaderboard', 'lb', 'top'].includes(cmd)) return cmdLeaderboard(m)
  } catch (e) {
    return m.reply(err('Economy error') + `\n> ◈ ${String(e?.message || e).slice(0, 200)}`)
  }
}

handler.help = ['balance', 'daily', 'work', 'fish', 'mine', 'coinflip <bet> <h|t>', 'slots <bet>', 'give <user> <amount>', 'deposit', 'withdraw', 'store', 'buy <item>', 'leaderboard']
handler.tags = ['economy']
handler.command = ['balance', 'bal', 'wallet', 'daily', 'work', 'fish', 'mine', 'coinflip', 'cf', 'slots', 'give', 'pay', 'transfer', 'deposit', 'dep', 'withdraw', 'wd', 'rob', 'store', 'ecoshop', 'market', 'buy', 'settitle', 'leaderboard', 'lb', 'top', 'eco']
handler.cooldown = 1500

export default handler
