import { pathToFileURL } from 'url'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(__dirname, '..')

const modules = [
  'config.js',
  'lib/print.js',
  'lib/store.js',
  'lib/simple.js',
  'lib/settings.js',
  'lib/runtime.js',
  'lib/plugin-runtime.js',
  'lib/commandLoader.js',
  'lib/voip.js',
  'lib/html.js',
  'lib/downloader.js',
  'lib/installer.js',
  'lib/apkpure.js',
  'lib/scraper.js',
  'lib/group-tools.js',
  'lib/moderation.js',
  'lib/protection.js',
  'handler.js',
  'main.js',
  'index.js'
]

let failed = 0

for (const file of modules) {
  try {
    await import(pathToFileURL(path.join(root, file)).href)
    console.log(`[OK] ${file}`)
  } catch (err) {
    failed++
    console.error(`[FAIL] ${file}: ${err.message}`)
  }
}

const { loadPlugins, getPlugins, getCommands } = await import(pathToFileURL(path.join(root, 'handler.js')).href)
const loaded = await loadPlugins()
console.log(`[OK] plugins loaded: ${loaded}`)
console.log(`[OK] commands indexed: ${getCommands().size}`)

if (!getPlugins().size) {
  failed++
  console.error('[FAIL] no plugins registered')
}

process.exit(failed ? 1 : 0)
