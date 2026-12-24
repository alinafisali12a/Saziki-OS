// Retry ladder for yt-dlp when YouTube refuses to hand out formats
// ("Requested format is not available", bot checks, 403 on datacenter IPs).
// Each rung changes ONE thing: cookies on/off, player client, or a looser -f selector.

export const isBlockError = (err) =>
  /Requested format is not available|Sign in to confirm|not a bot|HTTP Error 403|Only images are available|n challenge|nsig|player response/i
    .test(String(err?.stderr || err?.message || err || ''))

const stripCookies = (args) => {
  const out = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--cookies') { i++; continue }
    out.push(args[i])
  }
  return out
}

const withClients = (args, clients) => [...args, '--extractor-args', `youtube:player_client=${clients}`]

const withFormat = (args, fmt) => {
  const out = args.slice()
  const i = out.indexOf('-f')
  if (i >= 0 && fmt) out[i + 1] = fmt
  return out
}

// returns the alternative argument lists to try after the original failed
export const ladder = (args, { looseFormat } = {}) => {
  const hasCookies = args.includes('--cookies')
  const rungs = []
  if (looseFormat) rungs.push(withFormat(args, looseFormat))
  rungs.push(withClients(args, 'tv,web_safari,mweb'))
  rungs.push(withClients(stripCookies(args), 'android_vr,tv'))
  if (hasCookies) rungs.push(stripCookies(args))
  if (looseFormat) rungs.push(withFormat(withClients(stripCookies(args), 'android_vr,tv,web_safari'), looseFormat))
  return rungs
}

// runner(args) -> promise. Tries the original, then each rung, only while the failure looks like a block.
export const runWithLadder = async (runner, args, opts = {}) => {
  let lastErr
  try { return await runner(args) } catch (err) {
    if (!isBlockError(err)) throw err
    lastErr = err
  }
  for (const rung of ladder(args, opts)) {
    try { return await runner(rung) } catch (err) {
      if (!isBlockError(err)) throw err
      lastErr = err
    }
  }
  throw lastErr
}
