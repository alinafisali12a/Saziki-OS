// Retry ladder for yt-dlp when YouTube refuses to hand out formats
// ("Requested format is not available", "The page needs to be reloaded", bot checks, 403 on datacenter IPs).
// Each rung changes ONE thing: cookies on/off, player client, or a looser -f selector.
// The first rung that works is remembered (per process) and tried first next time, so a blocked
// setup only pays the retry cost once.

export const isBlockError = (err) =>
  /Requested format is not available|page needs to be reloaded|Sign in to confirm|not a bot|HTTP Error 403|Only images are available|n challenge|nsig|player response|Precondition check failed/i
    .test(String(err?.stderr || err?.message || err || ''))

const stripCookies = (args) => {
  const out = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--cookies') { i++; continue }
    out.push(args[i])
  }
  return out
}

// Options must go BEFORE a bare "--" separator, otherwise yt-dlp treats them as URLs.
const withClients = (args, clients) => {
  const extra = ['--extractor-args', `youtube:player_client=${clients}`]
  const i = args.indexOf('--')
  return i >= 0 ? [...args.slice(0, i), ...extra, ...args.slice(i)] : [...args, ...extra]
}

const withFormat = (args, fmt) => {
  const out = args.slice()
  const i = out.indexOf('-f')
  if (i >= 0 && fmt) out[i + 1] = fmt
  return out
}

// named rungs (alternatives to the original arguments)
export const rungs = (args, { looseFormat } = {}) => {
  const hasCookies = args.includes('--cookies')
  const list = []
  if (hasCookies) list.push({ name: 'no-cookies', args: stripCookies(args) })
  if (looseFormat) list.push({ name: 'loose-format', args: withFormat(args, looseFormat) })
  list.push({ name: 'clients-tv-mweb', args: withClients(args, 'tv,web_safari,mweb') })
  list.push({ name: 'android-vr-nocookies', args: withClients(stripCookies(args), 'android_vr,tv') })
  if (looseFormat) list.push({ name: 'android-vr-loose', args: withFormat(withClients(stripCookies(args), 'android_vr,tv,web_safari'), looseFormat) })
  return list
}

let sticky = null // name of the rung that last worked, or 'original'

export const stickyRung = () => sticky

// runner(args) -> promise. Tries the original and each rung, only while the failure looks like a block.
export const runWithLadder = async (runner, args, opts = {}) => {
  const all = [{ name: 'original', args }, ...rungs(args, opts)]
  const order = sticky ? [...all.filter((r) => r.name === sticky), ...all.filter((r) => r.name !== sticky)] : all
  let lastErr
  for (const r of order) {
    try {
      const res = await runner(r.args)
      sticky = r.name
      return res
    } catch (err) {
      if (!isBlockError(err)) throw err
      lastErr = err
    }
  }
  throw lastErr
}

export const _resetSticky = () => { sticky = null }
