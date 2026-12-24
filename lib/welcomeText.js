// Per-group custom welcome / goodbye messages.
// Store: database/welcome.json  { "<groupJid>": { welcome: {text,image}, bye: {text,image} } }
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'

const DB_DIR = path.dirname(config.storeFile || 'database/store.json')
const FILE = path.join(DB_DIR, 'welcome.json')
export const IMG_DIR = path.join(DB_DIR, 'welcome-img')

let cache = null
let timer = null

const load = () => {
  if (cache) return cache
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {} } catch { cache = {} }
  return cache
}

const save = () => {
  clearTimeout(timer)
  timer = setTimeout(() => {
    try {
      fs.mkdirSync(DB_DIR, { recursive: true })
      const tmp = `${FILE}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2))
      fs.renameSync(tmp, FILE)
    } catch {}
  }, 300)
  timer.unref?.()
}

export const MAX_TEXT = 900

export const getCustom = (groupId, kind) => load()?.[groupId]?.[kind] || null

export const setCustom = (groupId, kind, { text, image } = {}) => {
  const db = load()
  const g = (db[groupId] ||= {})
  const prev = g[kind] || {}
  g[kind] = {
    text: text !== undefined ? String(text).slice(0, MAX_TEXT) : prev.text || '',
    image: image !== undefined ? image : prev.image || null
  }
  save()
  return g[kind]
}

export const clearCustom = (groupId, kind) => {
  const db = load()
  const had = db[groupId]?.[kind]
  if (had?.image) { try { fs.unlinkSync(had.image) } catch {} }
  if (db[groupId]) {
    delete db[groupId][kind]
    if (!Object.keys(db[groupId]).length) delete db[groupId]
  }
  save()
  return !!had
}

export const saveImage = (groupId, kind, buffer) => {
  fs.mkdirSync(IMG_DIR, { recursive: true })
  const file = path.join(IMG_DIR, `${groupId.replace(/\W/g, '_')}-${kind}.jpg`)
  fs.writeFileSync(file, buffer)
  return file
}

// Placeholders: {user} {name} {group} {count} {desc}
export const renderText = (tpl, vars = {}) =>
  String(tpl || '').replace(/\{(user|name|group|count|desc)\}/gi, (_, k) => {
    const v = vars[k.toLowerCase()]
    return v === undefined || v === null ? '' : String(v)
  })

export const flushNow = () => { if (timer) { clearTimeout(timer); try { fs.mkdirSync(DB_DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(cache || {}, null, 2)) } catch {} } }
