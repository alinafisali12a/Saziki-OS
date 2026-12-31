// Minimal streaming ZIP reader (no dependencies, no full-file buffering).
// Supports stored (0) and deflate (8) entries, the formats used by APK / XAPK files.
// Not supported: ZIP64 (files over 4 GB), encryption.
import fs from 'node:fs'
import zlib from 'node:zlib'
import { pipeline } from 'node:stream/promises'

const SIG_EOCD = 0x06054b50
const SIG_CEN = 0x02014b50
const SIG_LOC = 0x04034b50

const readAt = async (fh, pos, len) => {
  const buf = Buffer.alloc(len)
  const { bytesRead } = await fh.read(buf, 0, len, pos)
  return bytesRead === len ? buf : buf.subarray(0, bytesRead)
}

export const listZip = async (file) => {
  const fh = await fs.promises.open(file, 'r')
  try {
    const { size } = await fh.stat()
    if (size < 22) throw new Error('NOT_ZIP')
    const tailLen = Math.min(size, 65557)
    const tail = await readAt(fh, size - tailLen, tailLen)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) { eocd = i; break }
    }
    if (eocd < 0) throw new Error('NOT_ZIP')
    const count = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('ZIP64_UNSUPPORTED')

    const cd = await readAt(fh, cdOffset, cdSize)
    const entries = []
    let p = 0
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === SIG_CEN) {
      const flags = cd.readUInt16LE(p + 8)
      const method = cd.readUInt16LE(p + 10)
      const csize = cd.readUInt32LE(p + 20)
      const usize = cd.readUInt32LE(p + 24)
      const nameLen = cd.readUInt16LE(p + 28)
      const extraLen = cd.readUInt16LE(p + 30)
      const commentLen = cd.readUInt16LE(p + 32)
      const offset = cd.readUInt32LE(p + 42)
      const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen)
      entries.push({ name, method, csize, usize, offset, flags, isDir: name.endsWith('/') })
      p += 46 + nameLen + extraLen + commentLen
    }
    return entries
  } finally {
    await fh.close()
  }
}

// Extract ONE entry to destPath (stream, constant memory). Returns bytes written.
export const extractEntry = async (file, entry, destPath) => {
  if (entry.flags & 1) throw new Error('ZIP_ENCRYPTED')
  if (entry.method !== 0 && entry.method !== 8) throw new Error('ZIP_METHOD_UNSUPPORTED')
  const fh = await fs.promises.open(file, 'r')
  let dataStart
  try {
    const head = await readAt(fh, entry.offset, 30)
    if (head.length < 30 || head.readUInt32LE(0) !== SIG_LOC) throw new Error('ZIP_BAD_HEADER')
    dataStart = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
  } finally {
    await fh.close()
  }
  const src = fs.createReadStream(file, { start: dataStart, end: dataStart + Math.max(entry.csize, 1) - 1 })
  const out = fs.createWriteStream(destPath)
  let written = 0
  const counter = async function* (it) { for await (const c of it) { written += c.length; yield c } }
  try {
    if (entry.csize === 0) { out.end(); await new Promise((r) => out.on('close', r)); return 0 }
    if (entry.method === 8) await pipeline(src, zlib.createInflateRaw(), counter, out)
    else await pipeline(src, counter, out)
  } catch (err) {
    try { fs.unlinkSync(destPath) } catch {}
    throw err
  }
  if (written !== entry.usize) {
    try { fs.unlinkSync(destPath) } catch {}
    throw new Error('ZIP_SIZE_MISMATCH')
  }
  return written
}

export const readEntryText = async (file, entry, maxBytes = 1024 * 1024) => {
  if (entry.usize > maxBytes) throw new Error('ENTRY_TOO_LARGE')
  const tmp = `${file}.${Math.random().toString(36).slice(2, 8)}.entry`
  try {
    await extractEntry(file, entry, tmp)
    return await fs.promises.readFile(tmp, 'utf8')
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}
