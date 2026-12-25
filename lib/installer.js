import {
  readFileSync,
  openSync,
  readSync,
  closeSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  createWriteStream,
  statSync,
  renameSync,
  chmodSync,
  unlinkSync
} from 'fs'
import zlib from 'zlib'
import { pipeline } from 'stream/promises'
import { spawn, exec, execFile } from 'child_process'
import { promisify } from 'util'
import path from 'path'
import config from '../config.js'
import logger from './print.js'

const execPromise = promisify(exec)

// Download links
const YTDLP_RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23'
const LUX_RELEASE = 'https://github.com/iawia002/lux/releases/latest/download'
const DENO_BASE = 'https://github.com/denoland/deno/releases/latest/download'
// gallery-dl publishes releases on Codeberg (GitHub kept as fallback)
const GALLERY_DL_PINNED = 'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.21/gallery-dl.bin'
const GALLERY_DL_API = 'https://codeberg.org/api/v1/repos/mikf/gallery-dl/releases/latest'
const GALLERY_DL_GITHUB = 'https://github.com/mikf/gallery-dl/releases/latest/download/gallery-dl.bin'
const TOOL_TIMEOUT = Math.max(15000, Number(config.toolDownloadTimeout) || 180000)
const CONF_HEADER = '# Generated at startup by lib/installer.js'

let ytdlpPromise = null
let luxPromise = null
let npmPromise = null
let galleryPromise = null
let denoPromise = null
let galleryLastError = ''
export const galleryDlLastError = () => galleryLastError
let installerLogged = false

const exeName = (name) => (process.platform === 'win32' ? `${name}.exe` : name)

export const binDir = () => {
  const dir = config.binFolder || path.join(process.cwd(), 'bin')
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch (err) {
      logger.warn(`Cannot create bin folder (${dir}): ${err.message}`)
    }
  }
  return dir
}

export const toolPath = (name) => path.join(binDir(), exeName(name))

const safeUnlink = (file) => {
  try {
    if (file && existsSync(file)) unlinkSync(file)
  } catch (err) {}
}

const makeExecutable = (file) => {
  if (process.platform === 'win32') return
  try {
    chmodSync(file, 0o755)
  } catch (err) {
    logger.warn(`chmod +x failed for ${file}: ${err.message}`)
  }
}

const sizeOf = (file) => {
  try {
    return statSync(file).size
  } catch (err) {
    return 0
  }
}

export const runProbe = (bin, args = ['--version'], timeout = 10000) =>
  new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      resolve(null)
      return
    }
    let out = ''
    let errText = ''
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch (err) {}
      resolve(null)
    }, timeout)
    if (child.stdout) child.stdout.on('data', (chunk) => { out += chunk })
    if (child.stderr) child.stderr.on('data', (chunk) => { errText += chunk })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0 ? (out || errText).trim().split('\n')[0] : null)
    })
  })

export const isWorking = async (bin, args = ['--version']) => Boolean(await runProbe(bin, args))

export const resolveTool = async (name, args = ['--version']) => {
  const local = toolPath(name)
  if (existsSync(local) && (await isWorking(local, args))) return local

  if (!String(process.env.PATH || '').includes(binDir())) {
    process.env.PATH = `${binDir()}${path.delimiter}${process.env.PATH || ''}`
  }
  if (await isWorking(name, args)) return name
  return null
}

const downloadTo = async (url, dest, options = {}) => {
  const timeout = options.timeout || TOOL_TIMEOUT
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const part = `${dest}.part`
  try {
    logger.info(`Downloading ${url}...`)
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'SazikiBot-Installer/1.0',
        Accept: 'application/octet-stream,*/*'
      }
    })
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
    if (!response.body) throw new Error('Empty response body')

    await pipeline(response.body, createWriteStream(part))
    const written = sizeOf(part)
    if (!written) throw new Error('Downloaded file is empty')

    const contentType = String(response.headers.get('content-type') || '')
    if (options.verify !== false && /text\/html/i.test(contentType)) {
      throw new Error('Server returned an HTML page instead of a binary')
    }
    if (written < (options.minBytes || 1024)) {
      throw new Error(`Downloaded file is suspiciously small (${written} bytes)`)
    }

    try {
      if (existsSync(dest)) unlinkSync(dest)
    } catch (err) {}
    renameSync(part, dest)
    makeExecutable(dest)
    return dest
  } catch (err) {
    safeUnlink(part)
    if (err.name === 'AbortError') throw new Error(`Download timed out after ${Math.round(timeout / 1000)}s`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------
// yt-dlp Installer
// ---------------------------------------------------------
const ytdlpAssets = () => {
  const platform = process.platform
  const arch = process.arch
  const candidates = []
  if (platform === 'win32') {
    candidates.push('yt-dlp.exe')
    if (arch === 'ia32') candidates.push('yt-dlp_x86.exe')
  } else if (platform === 'darwin') {
    candidates.push('yt-dlp_macos', 'yt-dlp')
  } else {
    if (arch === 'x64') candidates.push('yt-dlp_linux', 'yt-dlp')
    else if (arch === 'arm64') candidates.push('yt-dlp_linux_aarch64', 'yt-dlp')
    else if (arch === 'arm') candidates.push('yt-dlp_linux_armv7l', 'yt-dlp')
    else if (arch === 'ia32') candidates.push('yt-dlp_x86', 'yt-dlp')
    else candidates.push('yt-dlp')
  }
  return [...new Set(candidates)]
}

export const installYtDlp = async ({ force = false } = {}) => {
  if (!force) {
    const existing = await resolveTool('yt-dlp')
    if (existing) {
      logger.info(`yt-dlp already available (${existing})`)
      return existing
    }
  }
  if (!config.autoInstallTools && !force) return null

  const dest = toolPath('yt-dlp')
  const urls = ytdlpAssets().map((asset) => `${YTDLP_RELEASE}/${asset}`)

  for (const url of urls) {
    try {
      logger.info(`Installing/Updating yt-dlp from ${url}`)
      await downloadTo(url, dest)
      makeExecutable(dest)
      const version = await runProbe(dest, ['--version'], 20000)
      if (!version) throw new Error('binary downloaded but failed to execute')
      logger.success(`yt-dlp installed (${version}) -> ${dest}`)
      return dest
    } catch (err) {
      safeUnlink(dest)
      logger.warn(`yt-dlp install attempt failed: ${err.message}`)
    }
  }
  return null
}

export const ensureYtDlp = async ({ force = false } = {}) => {
  if (!ytdlpPromise || force) {
    ytdlpPromise = installYtDlp({ force }).catch(() => null)
  }
  return ytdlpPromise
}

// ---------------------------------------------------------
// Lux Installer
// ---------------------------------------------------------
const luxAssets = () => {
  const platform = process.platform
  const arch = process.arch
  const version = '0.24.1'
  if (platform === 'win32') {
    if (arch === 'x64') return `lux_${version}_Windows_x86_64.zip`
    if (arch === 'ia32') return `lux_${version}_Windows_i386.zip`
  } else if (platform === 'darwin') {
    if (arch === 'x64') return `lux_${version}_Darwin_x86_64.tar.gz`
    if (arch === 'arm64') return `lux_${version}_Darwin_arm64.tar.gz`
  } else {
    if (arch === 'x64') return `lux_${version}_Linux_x86_64.tar.gz`
    if (arch === 'arm64') return `lux_${version}_Linux_arm64.tar.gz`
    if (arch === 'arm') return `lux_${version}_Linux_armv6.tar.gz`
    if (arch === 'ia32') return `lux_${version}_Linux_i386.tar.gz`
  }
  return null
}

export const installLux = async ({ force = false } = {}) => {
  const existing = await resolveTool('lux')
  if (existing && !force) {
    logger.info(`lux already available (${existing})`)
    return existing
  }
  if (!config.autoInstallTools && !force) return null

  const asset = luxAssets()
  if (!asset) return null

  const dest = toolPath('lux')
  const url = `${LUX_RELEASE}/${asset}`
  const archivePath = path.join(binDir(), asset)

  try {
    logger.info(`Installing/Updating lux from ${url}`)
    await downloadTo(url, archivePath, { minBytes: 10000 })

    if (process.platform !== 'win32') {
      const cmd = `tar -xzf "${archivePath}" -C "${binDir()}"`
      await execPromise(cmd)
      const extracted = path.join(binDir(), 'lux')
      if (!existsSync(extracted)) throw new Error('lux binary not found after extraction')
      makeExecutable(extracted)
    }

    safeUnlink(archivePath)

    const version = await runProbe(dest, ['-v'], 20000)
    if (!version) throw new Error('binary downloaded but failed to execute')

    logger.success(`lux installed (${version}) -> ${dest}`)
    return dest
  } catch (err) {
    safeUnlink(archivePath)
    logger.error(`Automatic lux installation failed: ${err.message}`)
    return null
  }
}

export const ensureLux = async ({ force = false } = {}) => {
  if (!luxPromise || force) {
    luxPromise = installLux({ force }).catch(() => null)
  }
  return luxPromise
}

// ---------------------------------------------------------
// gallery-dl Installer (standalone Linux binary -> bin/gallery-dl)
// ---------------------------------------------------------
const galleryDlUrls = async () => {
  const urls = []
  if (process.env.GALLERY_DL_URL) urls.push(process.env.GALLERY_DL_URL)
  if (process.platform === 'win32') {
    urls.push(GALLERY_DL_PINNED.replace('gallery-dl.bin', 'gallery-dl.exe'))
    return urls
  }
  try {
    const res = await fetch(GALLERY_DL_API, { headers: { Accept: 'application/json', 'User-Agent': 'SazikiBot-Installer/1.0' } })
    if (res.ok) {
      const rel = await res.json()
      const asset = (rel.assets || []).find((a) => a.name === 'gallery-dl.bin')
      if (asset && asset.browser_download_url) urls.push(asset.browser_download_url)
    }
  } catch (err) {}
  urls.push(GALLERY_DL_PINNED, GALLERY_DL_GITHUB)
  return [...new Set(urls)]
}

export const galleryDlEnv = () => {
  const tmp = path.join(binDir(), '.tmp')
  try { mkdirSync(tmp, { recursive: true }) } catch (err) {}
  return { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp }
}

const probeGalleryDl = (bin, timeout = 90000) =>
  new Promise((resolve) => {
    const fail = (err, stderr) => {
      const detail = String(stderr || err.message || '').trim().split('\n').slice(-2).join(' ').slice(0, 250)
      resolve({ ok: false, detail: `${err.killed ? 'timed out; ' : ''}${detail}` })
    }
    execFile(bin, ['--version'], { timeout, env: galleryDlEnv() }, (err, stdout, stderr) => {
      if (err) return fail(err, stderr)
      const version = String(stdout).trim().split('\n')[0]
      execFile(bin, ['--list-extractors'], { timeout, env: galleryDlEnv(), maxBuffer: 32 * 1024 * 1024 }, (err2, _o, stderr2) => {
        if (err2) return fail(err2, stderr2)
        resolve({ ok: true, version })
      })
    })
  })

const elfArch = (file) => {
  try {
    const fd = openSync(file, 'r')
    const b = Buffer.alloc(20)
    readSync(fd, b, 0, 20, 0)
    closeSync(fd)
    if (b.readUInt32BE(0) !== 0x7f454c46) return null
    const m = b.readUInt16LE(18)
    return m === 0x3e ? 'x64' : m === 0xb7 ? 'arm64' : m === 0x28 ? 'arm' : m === 0x03 ? 'ia32' : `machine_${m}`
  } catch (err) {
    return null
  }
}

const GALLERY_WHL = 'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.21/gallery_dl-1.32.21-py3-none-any.whl'

const run1 = (cmd, args, timeout = 180000, env = process.env) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout, env, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({
        ok: !err,
        out: String(stdout || ''),
        err: String(stderr || (err && err.message) || '').trim().split('\n').slice(-2).join(' ').slice(0, 250)
      })
    )
  })

const PY_DEPS = ['requests', 'urllib3', 'idna', 'charset_normalizer', 'certifi']
const installPureDeps = async (py, lib, notes) => {
  const tmp = path.join(binDir(), '.tmp')
  mkdirSync(tmp, { recursive: true })
  for (const name of PY_DEPS) {
    try {
      const res = await fetch(`https://pypi.org/pypi/${name}/json`, { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`PyPI HTTP ${res.status}`)
      const meta = await res.json()
      const wheel = (meta.urls || []).find((f) => f.packagetype === 'bdist_wheel' && /-py3-none-any\.whl$/.test(f.filename))
      if (!wheel) throw new Error('no pure-python wheel')
      const file = path.join(tmp, wheel.filename)
      await downloadTo(wheel.url, file, { minBytes: 1000 })
      const z = await run1(py, ['-m', 'zipfile', '-e', file, lib], 60000)
      safeUnlink(file)
      if (!z.ok) throw new Error(`unzip: ${z.err}`)
    } catch (e) {
      notes.push(`dep ${name}: ${e.message}`)
    }
  }
}

const installGalleryDlPython = async (dest, notes) => {
  let py = null
  for (const c of ['python3', 'python']) {
    const r = await run1(c, ['--version'], 15000)
    if (r.ok) { py = c; break }
  }
  if (!py) { notes.push('python3 not found on this server'); return null }

  const dir = binDir()
  const lib = path.join(dir, 'pylib')
  const whl = path.join(dir, 'gallery_dl.whl')
  mkdirSync(lib, { recursive: true })

  let ready = false
  const pip = await run1(py, ['-m', 'pip', 'install', '--no-cache-dir', '--target', lib, 'gallery-dl'], 240000)
  if (pip.ok) ready = true
  else notes.push(`pip: ${pip.err}`)

  if (!ready) {
    try {
      await downloadTo(GALLERY_WHL, whl, { minBytes: 100000 })
      ready = true
    } catch (e) {
      notes.push(`wheel: ${e.message}`)
    }
  }
  if (!ready) return null

  const pyEnv = { ...process.env, PYTHONPATH: `${lib}${path.delimiter}${whl}` }
  if (!(await run1(py, ['-c', 'import requests'], 30000, pyEnv)).ok) {
    await installPureDeps(py, lib, notes)
  }

  const script =
    '#!/bin/sh\n' +
    'D="$(cd "$(dirname "$0")" && pwd)"\n' +
    'PYTHONPATH="$D/pylib:$D/gallery_dl.whl${PYTHONPATH:+:$PYTHONPATH}" exec ' + py + ' -m gallery_dl "$@"\n'
  writeFileSync(dest, script)
  makeExecutable(dest)
  const probe = await probeGalleryDl(dest, 60000)
  if (!probe.ok) { notes.push(`python run: ${probe.detail}`); safeUnlink(dest); return null }
  logger.success(`gallery-dl installed via Python (${probe.version}) -> ${dest}`)
  return dest
}

export const installGalleryDl = async ({ force = false } = {}) => {
  const local = toolPath('gallery-dl')
  if (existsSync(local) && !force && (await probeGalleryDl(local)).ok) return local
  if (!config.autoInstallTools && !force) return null

  const dest = local
  const errors = []
  galleryLastError = ''
  const skipBinary = process.platform === 'linux' && process.arch !== 'x64'
  if (skipBinary) errors.push(`standalone binary exists only for x64 (this server: ${process.arch})`)
  for (const url of skipBinary ? [] : await galleryDlUrls()) {
    try {
      logger.info(`Installing/Updating gallery-dl from ${url}`)
      await downloadTo(url, dest, { minBytes: 1_000_000 })
      const arch = elfArch(dest)
      if (arch && arch !== process.arch) {
        throw new Error(`binary is built for ${arch} but this server is ${process.arch}`)
      }
      makeExecutable(dest)
      const probe = await probeGalleryDl(dest)
      if (!probe.ok) throw new Error(`binary downloaded (${sizeOf(dest)} bytes) but cannot run: ${probe.detail || 'no output'}`)
      logger.success(`gallery-dl installed (${probe.version}) -> ${dest}`)
      return dest
    } catch (err) {
      safeUnlink(dest)
      errors.push(`${url.replace(/^https?:\/\//, '').slice(0, 60)} -> ${err.message}`)
      galleryLastError = errors.join(' | ')
      logger.warn(`gallery-dl install attempt failed: ${err.message}`)
    }
  }
  if (!errors.length) {
    galleryLastError = 'auto-install is disabled (config.autoInstallTools)'
    return null
  }
  const notes = []
  try {
    const viaPython = await installGalleryDlPython(dest, notes)
    if (viaPython) { galleryLastError = ''; return viaPython }
  } catch (e) {
    notes.push(e.message)
  }
  galleryLastError = `[${process.platform}/${process.arch}] ${errors.join(' | ')} || python fallback: ${notes.join(' ; ') || 'failed'}`
  return null
}

export const ensureGalleryDl = async ({ force = false } = {}) => {
  if (!galleryPromise || force) {
    galleryPromise = installGalleryDl({ force }).catch(() => null)
  }
  const result = await galleryPromise
  if (!result) galleryPromise = null
  return result
}

// ---------------------------------------------------------
// YouTube setup: Deno (JS runtime), cookies from env, yt-dlp.conf
// Railway wipes the disk on every deploy, so all of this is rebuilt at each start.
// ---------------------------------------------------------

// Minimal zip reader (central directory): returns the content of one entry.
const unzipEntry = (buf, wanted) => {
  let eocd = -1
  const stop = Math.max(0, buf.length - 70000)
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('Not a zip file')
  const count = buf.readUInt16LE(eocd + 10)
  let pos = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break
    const method = buf.readUInt16LE(pos + 10)
    const csize = buf.readUInt32LE(pos + 20)
    const nlen = buf.readUInt16LE(pos + 28)
    const elen = buf.readUInt16LE(pos + 30)
    const clen = buf.readUInt16LE(pos + 32)
    const lofs = buf.readUInt32LE(pos + 42)
    const name = buf.toString('utf8', pos + 46, pos + 46 + nlen)
    if (name === wanted) {
      const start = lofs + 30 + buf.readUInt16LE(lofs + 26) + buf.readUInt16LE(lofs + 28)
      const data = buf.subarray(start, start + csize)
      if (method === 0) return Buffer.from(data)
      if (method === 8) return zlib.inflateRawSync(data)
      throw new Error('Unsupported zip method ' + method)
    }
    pos += 46 + nlen + elen + clen
  }
  throw new Error(wanted + ' not found in the zip')
}

export const installDeno = async ({ force = false } = {}) => {
  if (!force) {
    const existing = await resolveTool('deno')
    if (existing) {
      logger.info('deno already available (' + existing + ')')
      return existing
    }
  }
  if (!config.autoInstallTools && !force) return null
  if (process.platform !== 'linux') return null
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : null
  if (!arch) return null

  const dest = toolPath('deno')
  const zipPath = path.join(binDir(), 'deno.zip')
  const url = DENO_BASE + '/deno-' + arch + '-unknown-linux-gnu.zip'
  try {
    logger.info('Installing deno from ' + url)
    await downloadTo(url, zipPath, { minBytes: 1000000, timeout: 240000 })
    const bin = unzipEntry(readFileSync(zipPath), 'deno')
    safeUnlink(zipPath)
    const tmp = dest + '.tmp'
    writeFileSync(tmp, bin)
    makeExecutable(tmp)
    renameSync(tmp, dest)
    const version = await runProbe(dest, ['--version'], 20000)
    if (!version) throw new Error('deno downloaded but failed to execute')
    logger.success('deno installed (' + version + ') -> ' + dest)
    return dest
  } catch (err) {
    safeUnlink(zipPath)
    safeUnlink(dest + '.tmp')
    logger.warn('deno install failed: ' + err.message)
    return null
  }
}

export const ensureDeno = async ({ force = false } = {}) => {
  if (!denoPromise || force) {
    denoPromise = installDeno({ force }).catch(() => null)
  }
  const result = await denoPromise
  if (!result) denoPromise = null
  return result
}

const cookieFilePath = () => path.join(process.cwd(), 'database', 'youtube-cookies.txt')

// YT_COOKIES_B64 = base64 of the Netscape cookies.txt (set it in the Railway Variables).
// Without the variable, an existing database/youtube-cookies.txt is left untouched.
export const restoreYoutubeCookies = () => {
  const b64 = String(process.env.YT_COOKIES_B64 || '').replace(/\s+/g, '')
  if (!b64) return false
  try {
    const text = Buffer.from(b64, 'base64').toString('utf8')
    if (text.indexOf('\t') === -1 || !/youtube\.com|google\.com/i.test(text)) {
      logger.warn('YT_COOKIES_B64 does not look like a valid cookies.txt (tabs or domains missing)')
      return false
    }
    mkdirSync(path.dirname(cookieFilePath()), { recursive: true })
    writeFileSync(cookieFilePath(), text)
    logger.success('YouTube cookies restored from YT_COOKIES_B64')
    return true
  } catch (err) {
    logger.warn('Cannot restore YouTube cookies: ' + err.message)
    return false
  }
}

// yt-dlp reads yt-dlp.conf automatically (working folder and next to the binary),
// so every plugin gets the JS runtime and the cookies without changing its own arguments.
// Plugins that pass --ignore-config skip this file.
export const writeYtDlpConf = (denoPath) => {
  const targets = [path.join(process.cwd(), 'yt-dlp.conf'), path.join(binDir(), 'yt-dlp.conf')]
  const lines = []
  if (denoPath) {
    const spec = /[\\/]/.test(denoPath) ? 'deno:' + path.resolve(denoPath) : 'deno'
    lines.push('--js-runtimes "' + spec + '"')
  }
  if (existsSync(cookieFilePath())) lines.push('--cookies "' + cookieFilePath() + '"')

  if (!lines.length) {
    // Remove a stale file that this module wrote earlier (never touch a hand-made one).
    for (const file of targets) {
      try {
        if (existsSync(file) && readFileSync(file, 'utf8').indexOf(CONF_HEADER) === 0) unlinkSync(file)
      } catch (err) {}
    }
    return false
  }

  const body = CONF_HEADER + '\n' + lines.join('\n') + '\n'
  let wrote = false
  for (const file of targets) {
    try {
      if (existsSync(file)) {
        const old = readFileSync(file, 'utf8')
        if (old === body) {
          wrote = true
          continue
        }
        // A hand-made config is kept as a backup the first time only.
        if (old.indexOf(CONF_HEADER) !== 0 && !existsSync(file + '.bak')) writeFileSync(file + '.bak', old)
      }
      writeFileSync(file, body)
      wrote = true
    } catch (err) {
      logger.warn('Cannot write ' + file + ': ' + err.message)
    }
  }
  if (wrote) logger.success('yt-dlp.conf ready (' + lines.length + ' option' + (lines.length > 1 ? 's' : '') + ')')
  return wrote
}

export const ensureYoutubeSetup = async ({ force = false } = {}) => {
  restoreYoutubeCookies()
  // First write: cookies only, so commands work while Deno is still downloading.
  writeYtDlpConf(null)
  const deno = await ensureDeno({ force })
  // Second write: with the Deno path.
  writeYtDlpConf(deno)
  return { deno }
}

// ---------------------------------------------------------
// NPM Tools Installer (fluent-ffmpeg)
// ---------------------------------------------------------
export const installNpmTools = async () => {
  try {
    if (existsSync(path.join(process.cwd(), 'node_modules', 'fluent-ffmpeg'))) return true
    logger.info('Installing fluent-ffmpeg via npm...')
    await execPromise('npm install fluent-ffmpeg', { timeout: 120000 })
    logger.success('fluent-ffmpeg installed successfully.')
    return true
  } catch (err) {
    logger.error(`Failed to install fluent-ffmpeg: ${err.message}`)
    return null
  }
}

export const ensureNpmTools = async () => {
  if (!npmPromise) {
    npmPromise = installNpmTools().catch(() => null)
  }
  return npmPromise
}

// ---------------------------------------------------------
// FFmpeg & Tools Management
// ---------------------------------------------------------
export const ensureFFmpeg = async () => {
  const existing = await resolveTool('ffmpeg', ['-version'])
  if (existing) return existing
  if (!config.autoInstallFfmpeg) {
    return null
  }
  logger.warn('ffmpeg auto-install is not bundled. Install it on the host or provide it in the bin folder.')
  return null
}

export const ensureTools = async ({ forceUpdate = false } = {}) => {
  if (!installerLogged) {
    installerLogged = true
    logger.info(`Tool installer active (bin folder: ${binDir()})`)
  }

  if (!config.autoInstallTools) {
    const youtube = await ensureYoutubeSetup()
    return {
      ytdlp: await resolveTool('yt-dlp'),
      lux: await resolveTool('lux'),
      galleryDl: await resolveTool('gallery-dl'),
      ffmpeg: await resolveTool('ffmpeg', ['-version']),
      deno: youtube.deno
    }
  }

  const [ytdlp, lux, galleryDl, ffmpeg, npmTools, youtube] = await Promise.all([
    ensureYtDlp({ force: forceUpdate }),
    ensureLux({ force: forceUpdate }),
    ensureGalleryDl({ force: forceUpdate }),
    ensureFFmpeg(),
    ensureNpmTools(),
    ensureYoutubeSetup({ force: forceUpdate })
  ])

  return { ytdlp, lux, galleryDl, ffmpeg, npmTools, deno: youtube.deno }
}

export const toolStatus = async () => ({
  binFolder: binDir(),
  autoInstall: Boolean(config.autoInstallTools),
  ytdlp: await resolveTool('yt-dlp'),
  lux: await resolveTool('lux'),
  galleryDl: await resolveTool('gallery-dl'),
  ffmpeg: await resolveTool('ffmpeg', ['-version']),
  deno: await resolveTool('deno')
})

export default {
  binDir,
  toolPath,
  resolveTool,
  isWorking,
  installYtDlp,
  ensureYtDlp,
  installLux,
  ensureLux,
  installGalleryDl,
  ensureGalleryDl,
  galleryDlLastError,
  galleryDlEnv,
  installDeno,
  ensureDeno,
  restoreYoutubeCookies,
  writeYtDlpConf,
  ensureYoutubeSetup,
  ensureFFmpeg,
  ensureTools,
  toolStatus
}
