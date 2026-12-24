import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import path from 'path'
import config from '../config.js'

const settingsFile = path.join(path.dirname(config.storeFile), 'settings.json')
let cache = null

const DEFAULTS = {
  welcome: config.welcome.enabled,
  goodbye: config.goodbye.enabled,
  antiLink: config.antiLink.enabled,
  antiSpam: config.antiSpam.enabled,
  antiCall: config.antiCall.enabled,
  antiFlood: false,
  antiBot: false,
  antiBadword: false,
  antiTag: false,
  antiSticker: false,
  antiMedia: false,
  antiVoice: false,
  antiDelete: false,
  antiDemote: false,
  antiPromote: false,
  antiGroupEdit: false,
  antiSpamCall: false,
  monitor: false,
  warnLimit: config.antiLink.warnLimit || 3
}

const ensureDir = () => {
  const dir = path.dirname(settingsFile)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

const load = () => {
  if (cache) return cache
  cache = { global: { ...DEFAULTS }, groups: {} }
  try {
    if (existsSync(settingsFile)) {
      const parsed = JSON.parse(readFileSync(settingsFile, 'utf-8'))
      cache.global = { ...DEFAULTS, ...(parsed.global || {}) }
      cache.groups = parsed.groups || {}
    }
  } catch {
    // use defaults
  }
  return cache
}

const save = () => {
  try {
    ensureDir()
    writeFileSync(settingsFile, JSON.stringify(cache, null, 2))
  } catch {
    // ignore
  }
}

export const getSettings = (groupId) => {
  const data = load()
  return {
    ...data.global,
    ...(groupId && data.groups[groupId] ? data.groups[groupId] : {})
  }
}

export const getGlobalSettings = () => ({ ...load().global })

export const setSetting = (key, value, groupId = null) => {
  const data = load()
  if (groupId) {
    data.groups[groupId] = { ...(data.groups[groupId] || {}), [key]: value }
  } else {
    data.global[key] = value
  }
  save()
  return value
}

export const toggleSetting = (key, groupId = null) => {
  const current = getSettings(groupId)[key]
  return setSetting(key, !current, groupId)
}

export const resetGroup = (groupId) => {
  const data = load()
  delete data.groups[groupId]
  save()
}

export default { getSettings, getGlobalSettings, setSetting, toggleSetting, resetGroup }
