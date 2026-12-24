/**
 * plugins/getlib.js
 * Owner-only: download the complete files of a GitHub repo or an npm package as one ZIP.
 * Commands: getlib | fetchlib | libzip | clonelib | libinfo
 * Options:  src:github|npm   ref:branch-or-tag   v:version
 * Env: GETLIB_MAX_MB (90) GETLIB_MAX_OUT_MB (100) GETLIB_MAX_UNPACKED_MB (400)
 *      GITHUB_TOKEN (optional, raises the GitHub API rate limit) GETLIB_PUBLIC=1 (allow everyone)
 */
import axios from 'axios'
import zlib from 'zlib'
import crypto from 'crypto'

function envMb(name, def) {
  var v = parseFloat(process.env[name] || '')
  return v > 0 ? v : def
}

var MAX_DL = envMb('GETLIB_MAX_MB', 90) * 1048576
var MAX_OUT = envMb('GETLIB_MAX_OUT_MB', 100) * 1048576
var MAX_UNPACKED = envMb('GETLIB_MAX_UNPACKED_MB', 400) * 1048576
var MAX_FILES = 60000
var UA = 'SazikiBot-getlib/1.0'
var GH_TOKEN = process.env.GITHUB_TOKEN || ''
var PUBLIC = process.env.GETLIB_PUBLIC === '1'
var busy = false

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function fmtBytes(n) {
  n = Number(n) || 0
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB'
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB'
  return n + ' B'
}

function hostOf(url) {
  return String(url).replace(/^https?:\/\//, '').split('/')[0]
}

async function react(m, emoji) {
  try { if (typeof m.react === 'function') await m.react(emoji) } catch (err) {}
}

function notFound(msg) {
  var e = new Error(msg)
  e.code = 'NOT_FOUND'
  return e
}

function ghHeaders() {
  var h = { 'User-Agent': UA, Accept: 'application/vnd.github+json' }
  if (GH_TOKEN) h.Authorization = 'Bearer ' + GH_TOKEN
  return h
}

async function http(url, opts) {
  opts = opts || {}
  var max = opts.max || MAX_DL
  try {
    var res = await axios.get(url, {
      responseType: opts.json ? 'json' : 'arraybuffer',
      timeout: opts.timeout || 120000,
      maxContentLength: max,
      maxBodyLength: max,
      maxRedirects: 5,
      headers: opts.headers || { 'User-Agent': UA },
      validateStatus: function () { return true }
    })
    var data = res.data
    if (!opts.json && !Buffer.isBuffer(data)) data = Buffer.from(data || '')
    return { status: res.status, data: data, headers: res.headers || {} }
  } catch (err) {
    var msg = String(err && err.message ? err.message : err)
    if (/maxContentLength|maxBodyLength/i.test(msg)) {
      throw new Error('Download is larger than the limit (' + Math.round(max / 1048576) + ' MB)')
    }
    if (/timeout/i.test(msg)) throw new Error('Request timed out: ' + hostOf(url))
    throw new Error('Network error: ' + msg.slice(0, 120))
  }
}

/* ------------------------------------------------------------------ */
/* input parsing                                                       */
/* ------------------------------------------------------------------ */

var OPT_RE = /^(src|ref|v|ver|version|branch|tag):(.+)$/i

function parseWords(words) {
  var opts = { src: '', ref: '', ver: '' }
  var target = ''
  for (var i = 0; i < words.length; i++) {
    var mm = OPT_RE.exec(words[i])
    if (mm) {
      var k = mm[1].toLowerCase()
      if (k === 'src') {
        var v = mm[2].toLowerCase()
        opts.src = (v === 'npm') ? 'npm' : ((v === 'github' || v === 'gh' || v === 'git') ? 'github' : '')
      } else if (k === 'ref' || k === 'branch' || k === 'tag') {
        opts.ref = mm[2]
      } else {
        opts.ver = mm[2]
      }
    } else if (!target) {
      target = words[i]
    }
  }
  return { opts: opts, target: target }
}

function parseTarget(raw, opts) {
  var s = String(raw || '').trim().replace(/^['"]+|['"]+$/g, '')
  var t = { kind: '', owner: '', repo: '', name: '', ref: opts.ref || '', ver: opts.ver || '', guess: false, forced: opts.src || '' }
  var m

  m = /^git@github\.com:([^\/\s]+)\/([^\/\s]+?)(?:\.git)?$/i.exec(s)
  if (m) { t.kind = 'github'; t.owner = m[1]; t.repo = m[2]; return t }

  m = /^(?:git\+)?https?:\/\/(?:www\.)?github\.com\/([^\/\s?#]+)\/([^\/\s?#]+)(?:\/(?:tree|blob|commits|releases\/tag)\/([^\/\s?#]+))?/i.exec(s)
  if (m) {
    t.kind = 'github'
    t.owner = m[1]
    t.repo = m[2].replace(/\.git$/i, '')
    if (m[3] && !t.ref) t.ref = m[3]
    return t
  }

  m = /^https?:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[^\/\s]+\/)?[^\/\s?#]+)(?:\/v\/([^\/\s?#]+))?/i.exec(s)
  if (m) {
    t.kind = 'npm'
    try { t.name = decodeURIComponent(m[1]) } catch (err) { t.name = m[1] }
    if (m[2] && !t.ver) t.ver = m[2]
    return t
  }

  var pm = /^(github|gh|npm):(.+)$/i.exec(s)
  if (pm) {
    t.forced = pm[1].toLowerCase() === 'npm' ? 'npm' : 'github'
    s = pm[2]
  }

  var hash = s.indexOf('#')
  if (hash > 0) {
    if (!t.ref) t.ref = s.slice(hash + 1)
    s = s.slice(0, hash)
  }

  var vm = /^(@[^\/@\s]+\/[^\/@\s]+|[^\/@\s]+)@([^\/@\s]+)$/.exec(s)
  if (vm) {
    s = vm[1]
    if (!t.ver) t.ver = vm[2]
  }

  s = s.replace(/\.git$/i, '').replace(/\/+$/, '')

  if (s.charAt(0) === '@') {
    t.kind = 'npm'
    t.name = s
  } else if (s.split('/').length === 2 && s.indexOf('/') > 0) {
    if (t.forced === 'npm') {
      t.kind = 'npm'
      t.name = '@' + s
    } else {
      t.kind = 'github'
      t.owner = s.split('/')[0]
      t.repo = s.split('/')[1]
      t.guess = t.forced !== 'github'
    }
  } else if (s.indexOf('/') < 0) {
    t.kind = 'npm'
    t.name = s
  }
  return t
}

function validateTarget(t) {
  if (!t.kind) return 'Could not understand the library name.'
  if (t.kind === 'npm') {
    if (!/^(?:@[a-z0-9~._-]+\/)?[a-z0-9~._-]+$/i.test(t.name) || t.name.length > 214) return 'Invalid npm package name.'
  } else {
    var re = /^[A-Za-z0-9_.-]{1,100}$/
    if (!re.test(t.owner) || !re.test(t.repo) || t.repo === '.' || t.repo === '..') return 'Invalid GitHub repository name.'
  }
  if (t.ref && (!/^[A-Za-z0-9._\/+@-]{1,120}$/.test(t.ref) || t.ref.indexOf('..') >= 0)) return 'Invalid ref (branch or tag).'
  if (t.ver && !/^[A-Za-z0-9._+-]{1,64}$/.test(t.ver)) return 'Invalid version.'
  return ''
}

function targetLabel(t) {
  if (t.kind === 'github') return t.owner + '/' + t.repo
  return t.name + (t.ver ? '@' + t.ver : '')
}

function parseRepoUrl(repo) {
  var url = ''
  if (typeof repo === 'string') url = repo
  else if (repo && typeof repo.url === 'string') url = repo.url
  if (!url) return null
  var m = /github\.com[:\/]([^\/\s]+)\/([^\/\s#]+?)(?:\.git)?(?:[#\/].*)?$/i.exec(url)
  if (!m) m = /^(?:github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(url)
  if (!m) return null
  return { owner: m[1], repo: m[2].replace(/\.git$/i, '') }
}

/* ------------------------------------------------------------------ */
/* ZIP reader (stats) and writer (pure Node)                           */
/* ------------------------------------------------------------------ */

var CRC_TABLE = (function () {
  var t = new Uint32Array(256)
  for (var n = 0; n < 256; n++) {
    var c = n
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  var c = 0xFFFFFFFF
  for (var i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function dosTime(sec) {
  var d = new Date((sec > 315532800 ? sec : 315532800) * 1000)
  var year = Math.max(1980, d.getUTCFullYear())
  var time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1)
  var date = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()
  return { time: time & 0xFFFF, date: date & 0xFFFF }
}

function buildZip(files, root) {
  var chunks = []
  var central = []
  var offset = 0
  var count = 0
  var unpacked = 0

  function push(b) { chunks.push(b); offset += b.length }

  for (var i = 0; i < files.length; i++) {
    var f = files[i]
    var nameBuf = Buffer.from(root + '/' + f.name, 'utf8')
    if (nameBuf.length > 65535) continue
    var raw = f.data
    var crc = crc32(raw)
    var method = 0
    var body = raw
    if (raw.length > 64) {
      var def = zlib.deflateRawSync(raw, { level: 6 })
      if (def.length < raw.length) { method = 8; body = def }
    }
    var dt = dosTime(f.mtime)

    var lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0x0800, 6)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt16LE(dt.time, 10)
    lh.writeUInt16LE(dt.date, 12)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(body.length, 18)
    lh.writeUInt32LE(raw.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)

    var localOffset = offset
    push(lh)
    push(nameBuf)
    push(body)

    var ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE((3 << 8) | 20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0x0800, 8)
    ch.writeUInt16LE(method, 10)
    ch.writeUInt16LE(dt.time, 12)
    ch.writeUInt16LE(dt.date, 14)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(body.length, 20)
    ch.writeUInt32LE(raw.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt16LE(0, 30)
    ch.writeUInt16LE(0, 32)
    ch.writeUInt16LE(0, 34)
    ch.writeUInt16LE(0, 36)
    var mode = (f.mode & 511) || 420
    ch.writeUInt32LE(((32768 | mode) << 16) >>> 0, 38)
    ch.writeUInt32LE(localOffset, 42)
    central.push(ch)
    central.push(nameBuf)
    count++
    unpacked += raw.length
  }

  var cdStart = offset
  var cd = Buffer.concat(central)
  push(cd)
  var end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(cdStart, 16)
  end.writeUInt16LE(0, 20)
  push(end)
  return { buf: Buffer.concat(chunks), files: count, bytes: unpacked }
}

function zipStats(buf) {
  var out = { files: 0, bytes: 0 }
  try {
    var min = Math.max(0, buf.length - 65557)
    for (var i = buf.length - 22; i >= min; i--) {
      if (buf.readUInt32LE(i) !== 0x06054b50) continue
      var total = buf.readUInt16LE(i + 10)
      var p = buf.readUInt32LE(i + 16)
      if (p === 0xFFFFFFFF) { out.files = total; return out }
      for (var n = 0; n < total; n++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break
        var usize = buf.readUInt32LE(p + 24)
        var nlen = buf.readUInt16LE(p + 28)
        var elen = buf.readUInt16LE(p + 30)
        var clen = buf.readUInt16LE(p + 32)
        var name = buf.toString('utf8', p + 46, p + 46 + nlen)
        if (name.charAt(name.length - 1) !== '/') { out.files++; out.bytes += usize }
        p += 46 + nlen + elen + clen
      }
      return out
    }
  } catch (err) {}
  return out
}

/* ------------------------------------------------------------------ */
/* TAR reader                                                          */
/* ------------------------------------------------------------------ */

function cstr(buf, off, len) {
  var end = off
  var max = Math.min(buf.length, off + len)
  while (end < max && buf[end] !== 0) end++
  return buf.toString('utf8', off, end)
}

function readNum(buf, off, len) {
  if (buf[off] & 0x80) {
    var n = buf[off] & 0x7f
    for (var i = 1; i < len; i++) n = n * 256 + buf[off + i]
    return n
  }
  var s = cstr(buf, off, len).trim()
  if (!s) return 0
  return parseInt(s, 8) || 0
}

function isZeroBlock(buf, pos) {
  for (var i = 0; i < 512; i++) if (buf[pos + i] !== 0) return false
  return true
}

function parsePax(buf) {
  var out = {}
  var pos = 0
  while (pos < buf.length) {
    var sp = buf.indexOf(32, pos)
    if (sp < 0) break
    var len = parseInt(buf.toString('latin1', pos, sp), 10)
    if (!(len > 0)) break
    var rec = buf.toString('utf8', sp + 1, pos + len - 1)
    var eq = rec.indexOf('=')
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1)
    pos += len
  }
  return out
}

function cleanName(raw) {
  var segs = String(raw).replace(/\\/g, '/').split('/')
  var out = []
  for (var i = 0; i < segs.length; i++) {
    var s = segs[i]
    if (!s || s === '.') continue
    if (s === '..') return ''
    out.push(s)
  }
  if (out.length > 1) out.shift()
  return out.join('/')
}

function untar(tar) {
  var map = Object.create(null)
  var order = []
  var pos = 0
  var longName = ''
  var pax = null
  var total = 0

  while (pos + 512 <= tar.length) {
    if (isZeroBlock(tar, pos)) break
    var name = cstr(tar, pos, 100)
    var size = readNum(tar, pos + 124, 12)
    var mtime = readNum(tar, pos + 136, 12)
    var mode = readNum(tar, pos + 100, 8)
    var tc = tar[pos + 156]
    var type = tc ? String.fromCharCode(tc) : '0'
    if (tar.toString('latin1', pos + 257, pos + 262) === 'ustar') {
      var prefix = cstr(tar, pos + 345, 155)
      if (prefix) name = prefix + '/' + name
    }
    if (type !== 'L' && type !== 'x' && type !== 'g' && pax && pax.size) {
      var ps = parseInt(pax.size, 10)
      if (ps >= 0) size = ps
    }
    var dataStart = pos + 512
    var dataEnd = dataStart + size
    if (dataEnd > tar.length) throw new Error('Archive is truncated')

    if (type === 'L') {
      longName = cstr(tar, dataStart, size)
    } else if (type === 'x') {
      pax = parsePax(tar.subarray(dataStart, dataEnd))
    } else if (type === 'g') {
      pax = pax
    } else {
      if (longName) { name = longName; longName = '' }
      if (pax && pax.path) name = pax.path
      var mt = (pax && pax.mtime) ? Math.floor(parseFloat(pax.mtime)) : mtime
      pax = null
      if (type === '0' || type === '7') {
        var clean = cleanName(name)
        if (clean) {
          total += size
          if (total > MAX_UNPACKED) throw new Error('Package is too large when unpacked')
          if (!map[clean]) order.push(clean)
          map[clean] = { name: clean, data: tar.subarray(dataStart, dataEnd), mtime: mt, mode: mode }
          if (order.length > MAX_FILES) throw new Error('Package has too many files')
        }
      }
    }
    pos = dataStart + Math.ceil(size / 512) * 512
  }

  return order.map(function (n) { return map[n] })
}

/* ------------------------------------------------------------------ */
/* npm                                                                 */
/* ------------------------------------------------------------------ */

async function npmManifest(name, spec) {
  var url = 'https://registry.npmjs.org/' + name.replace('/', '%2F') + '/' + encodeURIComponent(spec)
  var r = await http(url, {
    json: true,
    timeout: 25000,
    max: 20 * 1048576,
    headers: { 'User-Agent': UA, Accept: 'application/json' }
  })
  if (r.status === 404) throw notFound('npm package or version not found: ' + name + (spec !== 'latest' ? '@' + spec : ''))
  if (r.status !== 200 || !r.data || typeof r.data !== 'object' || !r.data.version) {
    throw new Error('npm registry answered ' + r.status)
  }
  return r.data
}

function verifyTarball(buf, dist) {
  if (dist && typeof dist.integrity === 'string') {
    var parts = dist.integrity.split(' ')
    for (var i = 0; i < parts.length; i++) {
      var m = /^(sha512|sha384|sha256|sha1)-(.+)$/.exec(parts[i])
      if (m) {
        var d = crypto.createHash(m[1]).update(buf).digest('base64')
        return d === m[2] ? 'ok' : 'bad'
      }
    }
  }
  if (dist && typeof dist.shasum === 'string') {
    return crypto.createHash('sha1').update(buf).digest('hex') === dist.shasum ? 'ok' : 'bad'
  }
  return 'none'
}

async function fetchNpm(t, status) {
  await status('Reading npm registry')
  var man = await npmManifest(t.name, t.ver || 'latest')
  var dist = man.dist || {}
  if (!dist.tarball) throw new Error('This package version has no tarball')

  var tgz = null
  var check = 'none'
  for (var attempt = 1; attempt <= 2; attempt++) {
    await status('Downloading from npm' + (attempt > 1 ? ' (retry)' : ''))
    var r = await http(dist.tarball, { timeout: 180000 })
    if (r.status !== 200) {
      if (attempt === 2) throw new Error('npm tarball answered ' + r.status)
      continue
    }
    check = verifyTarball(r.data, dist)
    if (check === 'bad') {
      if (attempt === 2) throw new Error('Integrity check failed twice. Try again later.')
      continue
    }
    tgz = r.data
    break
  }
  if (!tgz) throw new Error('Could not download the tarball')

  await status('Unpacking')
  var tar
  try {
    tar = zlib.gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED })
  } catch (err) {
    throw new Error('Could not unpack the tarball (' + String(err && err.message ? err.message : err).slice(0, 80) + ')')
  }
  var files = untar(tar)
  if (!files.length) throw new Error('The package is empty')

  await status('Building ZIP')
  var safe = man.name.replace(/^@/, '').replace(/\//g, '-')
  var root = safe + '-' + man.version
  var z = buildZip(files, root)
  return {
    buf: z.buf,
    fileName: root + '.zip',
    sourceLabel: 'npm, version ' + man.version,
    name: man.name,
    files: z.files,
    bytes: z.bytes,
    note: 'Published build (ready to run). Integrity: ' + (check === 'ok' ? 'verified' : 'not available'),
    kind: 'npm'
  }
}

/* ------------------------------------------------------------------ */
/* GitHub                                                              */
/* ------------------------------------------------------------------ */

function refUrls(owner, repo, ref) {
  var base = 'https://codeload.github.com/' + owner + '/' + repo + '/zip/'
  var enc = ref.split('/').map(encodeURIComponent).join('/')
  if (ref === 'HEAD' || /^[0-9a-f]{40}$/i.test(ref)) return [base + enc]
  return [base + 'refs/heads/' + enc, base + 'refs/tags/' + enc, base + enc]
}

async function downloadRef(owner, repo, ref) {
  var urls = refUrls(owner, repo, ref)
  for (var i = 0; i < urls.length; i++) {
    var r = await http(urls[i], { timeout: 180000 })
    if (r.status === 200 && r.data && r.data.length > 100 && r.data[0] === 0x50 && r.data[1] === 0x4b) return r.data
    if (r.status !== 404 && r.status !== 200) throw new Error('GitHub answered ' + r.status)
  }
  return null
}

async function fetchGithub(t, status) {
  await status('Reading GitHub repository')
  var info = null
  var r = await http('https://api.github.com/repos/' + t.owner + '/' + t.repo, {
    json: true, timeout: 20000, max: 5 * 1048576, headers: ghHeaders()
  })
  if (r.status === 200 && r.data && r.data.full_name) info = r.data
  else if (r.status === 404) throw notFound('GitHub repository not found: ' + t.owner + '/' + t.repo)

  var owner = info ? info.owner.login : t.owner
  var repo = info ? info.name : t.repo
  var ref = t.ref || (info && info.default_branch) || 'HEAD'

  await status('Downloading from GitHub')
  var buf = await downloadRef(owner, repo, ref)
  if (!buf && t.softRef && info && info.default_branch && info.default_branch !== ref) {
    ref = info.default_branch
    buf = await downloadRef(owner, repo, ref)
  }
  if (!buf) {
    if (!info) throw notFound('GitHub repository or ref not found: ' + t.owner + '/' + t.repo)
    throw new Error('Ref not found: ' + ref + ' (check the branch or tag name)')
  }

  await status('Checking ZIP')
  var st = zipStats(buf)
  var shortRef = ref.length > 12 && /^[0-9a-f]+$/i.test(ref) ? ref.slice(0, 10) : ref
  return {
    buf: buf,
    fileName: repo + '-' + shortRef.replace(/[^\w.-]+/g, '_') + '.zip',
    sourceLabel: 'GitHub, ref ' + shortRef,
    name: owner + '/' + repo,
    files: st.files,
    bytes: st.bytes,
    note: 'Repository source (may be TypeScript and may need a build step)',
    kind: 'github'
  }
}

/* ------------------------------------------------------------------ */
/* resolve + fetch                                                     */
/* ------------------------------------------------------------------ */

async function prepareTarget(t) {
  if (t.kind === 'npm' && t.forced === 'github') {
    var man = await npmManifest(t.name, t.ver || 'latest')
    var gh = parseRepoUrl(man.repository)
    if (!gh) throw new Error('This package does not list a GitHub repository. Use src:npm instead.')
    return {
      kind: 'github', owner: gh.owner, repo: gh.repo, name: '',
      ref: t.ref || man.gitHead || '', softRef: !t.ref && !!man.gitHead,
      ver: '', guess: false, forced: 'github'
    }
  }
  return t
}

async function fetchLibrary(t, status) {
  var target = await prepareTarget(t)
  if (target.kind === 'github') {
    try {
      return await fetchGithub(target, status)
    } catch (err) {
      if (err && err.code === 'NOT_FOUND' && target.guess) {
        await status('Not on GitHub, trying npm')
        var alt = { kind: 'npm', name: '@' + target.owner + '/' + target.repo, ver: target.ver, ref: '', forced: '' }
        try {
          return await fetchNpm(alt, status)
        } catch (err2) {
          throw new Error('Not found on GitHub (' + target.owner + '/' + target.repo + ') or on npm (' + alt.name + ')')
        }
      }
      throw err
    }
  }
  return fetchNpm(target, status)
}

/* ------------------------------------------------------------------ */
/* info                                                                */
/* ------------------------------------------------------------------ */

async function githubInfo(t) {
  var r = await http('https://api.github.com/repos/' + t.owner + '/' + t.repo, {
    json: true, timeout: 20000, max: 5 * 1048576, headers: ghHeaders()
  })
  if (r.status === 404) throw notFound('GitHub repository not found: ' + t.owner + '/' + t.repo)
  if (r.status !== 200 || !r.data) throw new Error('GitHub answered ' + r.status)
  var d = r.data
  var rows = []
  rows.push('> ✦ *Name:* ' + d.full_name)
  rows.push('> ✦ *Source:* GitHub')
  if (d.description) rows.push('> ◈ *About:* ' + String(d.description).slice(0, 160))
  rows.push('> ◈ *Default branch:* ' + d.default_branch)
  rows.push('> ◈ *Stars:* ' + d.stargazers_count + ' | *Forks:* ' + d.forks_count)
  if (d.license && d.license.spdx_id) rows.push('> ◈ *License:* ' + d.license.spdx_id)
  rows.push('> ◈ *Repo size:* ' + fmtBytes((d.size || 0) * 1024) + ' (with history)')
  if (d.pushed_at) rows.push('> ◈ *Last push:* ' + String(d.pushed_at).slice(0, 10))
  if (d.archived) rows.push('> ⚠ *Archived repository*')
  return rows
}

async function npmInfo(t) {
  var man = await npmManifest(t.name, t.ver || 'latest')
  var dist = man.dist || {}
  var gh = parseRepoUrl(man.repository)
  var rows = []
  rows.push('> ✦ *Name:* ' + man.name + '@' + man.version)
  rows.push('> ✦ *Source:* npm')
  if (man.description) rows.push('> ◈ *About:* ' + String(man.description).slice(0, 160))
  if (man.license) rows.push('> ◈ *License:* ' + (typeof man.license === 'string' ? man.license : 'see package'))
  if (dist.fileCount) rows.push('> ◈ *Files:* ' + dist.fileCount)
  if (dist.unpackedSize) rows.push('> ◈ *Unpacked:* ' + fmtBytes(dist.unpackedSize))
  rows.push('> ◈ *Dependencies:* ' + Object.keys(man.dependencies || {}).length)
  if (gh) rows.push('> ◈ *GitHub:* ' + gh.owner + '/' + gh.repo)
  return rows
}

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */

function helpText(prefix) {
  return [
    '⌘ *𝗟𝗜𝗕𝗥𝗔𝗥𝗬 𝗙𝗘𝗧𝗖𝗛𝗘𝗥* ⌘',
    '',
    '✦ *𝗨𝗦𝗔𝗚𝗘*',
    '> ✦ *GitHub repo:* ' + prefix + 'getlib whiskeysockets/baileys',
    '> ✦ *npm package:* ' + prefix + 'getlib @whiskeysockets/baileys',
    '> ✦ *Plain npm name:* ' + prefix + 'getlib axios',
    '> ✦ *Details only:* ' + prefix + 'getlib info <name>',
    '',
    '✦ *𝗢𝗣𝗧𝗜𝗢𝗡𝗦*',
    '> ◈ *src:github* or *src:npm* forces the source',
    '> ◈ *ref:branch* picks a branch, tag or commit',
    '> ◈ *v:1.2.3* picks an npm version (or name@1.2.3)',
    '',
    '✦ *𝗧𝗜𝗣*',
    '> ◈ *GitHub* gives the full source (often TypeScript)',
    '> ◈ *npm* gives the built JS, ready to edit and run',
    '',
    '▷ _Links to github.com and npmjs.com also work_'
  ].join('\n')
}

function makeStatus(conn, m, label) {
  var key = null
  return async function (step) {
    var text = '〘 ⏳ 〙 *Fetching library*\n> ◈ *Target:* ' + label + '\n> ◈ *Step:* ' + step
    try {
      if (key) {
        await conn.sendMessage(m.chat, { text: text, edit: key })
      } else {
        var s = await conn.sendMessage(m.chat, { text: text }, { quoted: m.raw || m })
        key = (s && s.key) ? s.key : null
      }
    } catch (err) {}
    return key
  }
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

async function handler(m, ctx) {
  ctx = ctx || {}
  var conn = ctx.conn
  var prefix = ctx.usedPrefix || '.'
  var command = String(ctx.command || '').toLowerCase()
  var isOwner = !!(ctx.isOwner || m.senderIsOwner)

  if (!isOwner && !PUBLIC) {
    return m.reply('〘 ✕ 〙 *Owner only*\n> ◈ This command is restricted to the bot owner.')
  }

  var words = Array.isArray(ctx.args) ? ctx.args.map(String) : String(ctx.args == null ? '' : ctx.args).split(/\s+/)
  words = words.filter(Boolean)

  var wantInfo = command === 'libinfo'
  if (words.length > 1 && /^(info|about)$/i.test(words[0])) {
    wantInfo = true
    words.shift()
  }
  if (!words.length || /^help$/i.test(words[0])) return m.reply(helpText(prefix))

  var parsed = parseWords(words)
  var t = parseTarget(parsed.target, parsed.opts)
  var bad = validateTarget(t)
  if (bad) {
    return m.reply('〘 ⚠ 〙 *Invalid input*\n> ◈ ' + bad + '\n\n▷ _' + prefix + 'getlib help shows examples_')
  }

  if (busy) return m.reply('〘 ⏳ 〙 *Still working*\n> ◈ Wait for the previous download to finish.')
  busy = true

  var label = targetLabel(t)
  try {
    await react(m, '⏳')

    if (wantInfo) {
      var rows
      try {
        rows = t.kind === 'github' ? await githubInfo(t) : await npmInfo(t)
      } catch (err) {
        if (err && err.code === 'NOT_FOUND' && t.kind === 'github' && t.guess) {
          rows = await npmInfo({ kind: 'npm', name: '@' + t.owner + '/' + t.repo, ver: t.ver })
        } else {
          throw err
        }
      }
      await react(m, '✅')
      return m.reply(['⌘ *𝗟𝗜𝗕𝗥𝗔𝗥𝗬 𝗜𝗡𝗙𝗢* ⌘', '', '✦ *𝗗𝗘𝗧𝗔𝗜𝗟𝗦*'].concat(rows).concat(['', '▷ _' + prefix + 'getlib ' + label + ' downloads it_']).join('\n'))
    }

    var status = makeStatus(conn, m, label)
    await status('Starting')
    var res = await fetchLibrary(t, status)

    if (res.buf.length > MAX_OUT) {
      throw new Error('The ZIP is ' + fmtBytes(res.buf.length) + ', over the send limit of ' + fmtBytes(MAX_OUT) + '. Try src:npm or raise GETLIB_MAX_OUT_MB.')
    }

    var folder = res.name.replace(/^@/, '').replace(/[\/]/g, '-')
    var caption = [
      '〘 ✓ 〙 *Library ready*',
      '> ✦ *Name:* ' + res.name,
      '> ✦ *Source:* ' + res.sourceLabel,
      '> ✦ *Files:* ' + res.files,
      '> ✦ *Unpacked:* ' + fmtBytes(res.bytes),
      '> ✦ *ZIP:* ' + fmtBytes(res.buf.length),
      '> ◈ *Note:* ' + res.note,
      '',
      '▷ _Unzip to libs/' + folder + ', then use "file:./libs/' + folder + '" in package.json_'
    ].join('\n')

    await conn.sendMessage(m.chat, {
      document: res.buf,
      mimetype: 'application/zip',
      fileName: res.fileName,
      caption: caption
    }, { quoted: m.raw || m })
    await react(m, '✅')
  } catch (err) {
    await react(m, '❌')
    var msg = String(err && err.message ? err.message : err).replace(/\s+/g, ' ').slice(0, 250)
    return m.reply('〘 ✕ 〙 *Fetch failed*\n> ◈ *Target:* ' + label + '\n> ◈ ' + msg)
  } finally {
    busy = false
  }
}

handler.help = ['getlib <name>', 'getlib info <name>']
handler.tags = ['owner', 'tools']
handler.command = ['getlib', 'fetchlib', 'libzip', 'clonelib', 'libinfo']
handler.cooldown = 5000

export default handler