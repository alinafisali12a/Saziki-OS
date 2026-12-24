import { existsSync, readdirSync, statSync, unlinkSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const temp = path.join(__dirname, '..', 'temp')

if (!existsSync(temp)) {
  console.log('temp folder not found')
  process.exit(0)
}

let removed = 0
for (const entry of readdirSync(temp)) {
  const full = path.join(temp, entry)
  if (statSync(full).isFile()) {
    unlinkSync(full)
    removed++
  }
}
console.log(`removed ${removed} temporary files (session and database preserved)`)
