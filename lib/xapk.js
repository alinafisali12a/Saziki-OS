// Split an XAPK bundle into the pieces users actually want:
//   - single base APK  (+ optional OBB expansion files)  -> sent as separate files
//   - several split APKs (config.*.apk)                  -> keep the XAPK as is (needs an installer)
import fs from 'node:fs'
import path from 'node:path'
import { listZip, extractEntry, readEntryText } from './zipread.js'

const isApk = (n) => /\.apk$/i.test(n) && !n.includes('/')
const isObb = (n) => /\.obb$/i.test(n)

export const inspectXapk = async (file) => {
  const entries = (await listZip(file)).filter((e) => !e.isDir)
  const apks = entries.filter((e) => isApk(e.name))
  const obbs = entries.filter((e) => isObb(e.name))
  const manifestEntry = entries.find((e) => e.name === 'manifest.json')
  let manifest = null
  if (manifestEntry) {
    try { manifest = JSON.parse(await readEntryText(file, manifestEntry)) } catch { manifest = null }
  }
  const pkg = manifest?.package_name || null

  // base APK: <package>.apk, otherwise the biggest root-level apk when there is only one apk
  let base = null
  if (pkg) base = apks.find((e) => e.name.toLowerCase() === `${pkg}.apk`.toLowerCase()) || null
  const splits = apks.filter((e) => e !== base && /^(config\.|split_)/i.test(e.name))
  if (!base && apks.length === 1) base = apks[0]
  const single = Boolean(base) && splits.length === 0 && apks.length === 1

  return { manifest, pkg, apks, obbs, base, splits, single, entries }
}

// Extracts base APK + OBBs into destDir. Returns [{ file, fileName, size, kind }]
export const unpackXapk = async (file, info, destDir) => {
  fs.mkdirSync(destDir, { recursive: true })
  const out = []
  const jobs = [{ entry: info.base, kind: 'apk' }, ...info.obbs.map((entry) => ({ entry, kind: 'obb' }))]
  for (const { entry, kind } of jobs) {
    const fileName = path.basename(entry.name) // never trust paths inside the archive
    const dest = path.join(destDir, fileName)
    const size = await extractEntry(file, entry, dest)
    out.push({ file: dest, fileName, size, kind, zipPath: entry.name })
  }
  return out
}
