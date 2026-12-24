import { exec } from 'node:child_process'
import { promisify } from 'node:util'
import { performance } from 'node:perf_hooks'
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'
import logger from '../lib/print.js'

const execPromise = promisify(exec)
const EXEC_TIMEOUT_MS = 35_000
const MAX_OUTPUT_LEN = 9900

const BLOCKED_KEYWORDS = [
  'rm -rf',
  'mkfs',
  'dd if=',
  'shutdown',
  'reboot',
  'init 0',
  'init 6',
  'chmod -r 777',
  'sudo ',
  'fs.unlink',
  'fs.rm',
  'fs.rmdir',
  'process.exit',
  'os.remove',
  'os.system',
  'subprocess',
  'shutil.rmtree'
]

const RUNTIMES = {
  js: { ext: '.mjs', bin: 'node', label: 'Node.js (ESM)' },
  javascript: { ext: '.mjs', bin: 'node', label: 'Node.js (ESM)' },
  node: { ext: '.mjs', bin: 'node', label: 'Node.js (ESM)' },
  cjs: { ext: '.cjs', bin: 'node', label: 'Node.js (CommonJS)' },
  py: { ext: '.py', bin: 'python3', label: 'Python 3' },
  python: { ext: '.py', bin: 'python3', label: 'Python 3' },
  python3: { ext: '.py', bin: 'python3', label: 'Python 3' },
  sh: { ext: '.sh', bin: 'bash', label: 'Bash Shell' },
  bash: { ext: '.sh', bin: 'bash', label: 'Bash Shell' },
  shell: { ext: '.sh', bin: 'bash', label: 'Bash Shell' }
}

const findBlockedKeyword = (code) => {
  const lower = String(code || '').toLowerCase()
  for (const keyword of BLOCKED_KEYWORDS) {
    if (lower.includes(keyword.toLowerCase())) return keyword
  }
  return null
}

const stripCodeFences = (input) => {
  const trimmed = String(input || '').trim()
  const fenceMatch = /^```[\w-]*\n?([\s\S]*?)```$/u.exec(trimmed)
  return fenceMatch ? fenceMatch[1].trim() : trimmed
}

const extractCode = (m, text, command) => {
  const rawBody = String(m.text || text || '').trim()
  const withoutCmd = rawBody.replace(new RegExp(`^\\S*${command}\\s*`, 'i'), '').trim()
  const firstSpace = withoutCmd.search(/\s/)

  if (firstSpace === -1) {
    return {
      lang: withoutCmd.toLowerCase(),
      code: stripCodeFences(m.quoted?.text || '')
    }
  }

  const lang = withoutCmd.slice(0, firstSpace).trim().toLowerCase()
  const inlineCode = withoutCmd.slice(firstSpace).trim()
  return {
    lang,
    code: stripCodeFences(inlineCode || m.quoted?.text || '')
  }
}

const usage = (prefix, cmd) => [
  '⌘ *𝗖𝗢𝗗𝗘 𝗘𝗫𝗘𝗖𝗨𝗧𝗜𝗢𝗡 𝗘𝗡𝗚𝗜𝗡𝗘* ⌘',
  '',
  `> ◈ *Inline:* ${prefix}${cmd} <lang> <code>`,
  `> ◈ *Reply Mode:* Reply to a code message with ${prefix}${cmd} <lang>`,
  '> ◈ *Runtimes:* `js` • `cjs` • `py` • `bash`',
  '> ◈ *Timeout:* 15 Seconds',
  '',
  '✦ *𝗘𝗫𝗔𝗠𝗣𝗟𝗘𝗦*',
  `▷ _${prefix}${cmd} bash npm list --depth=0_`,
  `▷ _${prefix}${cmd} js console.log(process.versions.v8)_`,
  `▷ _${prefix}${cmd} py print([x**2 for x in range(5)])_`
].join('\n')

let handler = async (m, { conn, args, usedPrefix = '.', command = 'run', text }) => {
  if (!args?.length) {
    return conn.sendMessage(
      m.chat,
      { text: usage(usedPrefix, command) },
      { quoted: m.raw || m }
    )
  }

  const { lang, code } = extractCode(m, text, command)
  const runtime = RUNTIMES[lang]

  if (!runtime) {
    return conn.sendMessage(
      m.chat,
      {
        text: [
          '〘 ✕ 〙 *𝗨𝗡𝗦𝗨𝗣𝗣𝗢𝗥𝗧𝗘𝗗 𝗥𝗨𝗡𝗧𝗜𝗠𝗘*',
          '',
          `> ◈ *Provided:* \`${lang || 'none'}\``,
          '> ◈ *Supported:* `js` • `cjs` • `py` • `bash`'
        ].join('\n')
      },
      { quoted: m.raw || m }
    )
  }

  if (!code) {
    return conn.sendMessage(
      m.chat,
      { text: usage(usedPrefix, command) },
      { quoted: m.raw || m }
    )
  }

  const blocked = findBlockedKeyword(code)
  if (blocked) {
    return conn.sendMessage(
      m.chat,
      {
        text: [
          '〘 ⚠ 〙 *𝗦𝗘𝗖𝗨𝗥𝗜𝗧𝗬 𝗚𝗨𝗔𝗥𝗗*',
          '',
          `> ◈ *Restricted Token:* \`${blocked}\``,
          '> ◈ *Action:* Execution denied by sandbox policy.'
        ].join('\n')
      },
      { quoted: m.raw || m }
    )
  }

  const sent = await conn
    .sendMessage(
      m.chat,
      { text: `✦ *Executing ${runtime.label} snippet...*` },
      { quoted: m.raw || m }
    )
    .catch(() => null)

  const editOrReply = async (content) => {
    if (sent?.key) {
      try {
        await conn.sendMessage(m.chat, { text: content, edit: sent.key })
        return
      } catch {}
    }
    await conn.sendMessage(m.chat, { text: content }, { quoted: m.raw || m })
  }

  const tempDir = config.tempFolder || './temp'
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true })

  const filePath = path.join(tempDir, `exec_${Date.now()}${runtime.ext}`)
  const startPerf = performance.now()

  try {
    fs.writeFileSync(filePath, code, 'utf8')

    const { stdout, stderr } = await execPromise(`${runtime.bin} "${filePath}"`, {
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 5 * 1024 * 1024
    })

    const duration = (performance.now() - startPerf).toFixed(1)
    const output = String(stdout || '').trim()
    const error = String(stderr || '').trim()

    const lines = [
      '⌘ *𝗘𝗫𝗘𝗖𝗨𝗧𝗜𝗢𝗡 𝗥𝗘𝗣𝗢𝗥𝗧* ⌘',
      '',
      `> ◈ *Runtime:* ${runtime.label}`,
      `> ◈ *Duration:* ${duration} ms`,
      `> ◈ *Status:* Completed ✓`
    ]

    if (output) {
      lines.push('', '✦ *𝗦𝗧𝗗𝗢𝗨𝗧*', `\`\`\`\n${output.slice(0, MAX_OUTPUT_LEN)}\n\`\`\``)
    }

    if (error) {
      lines.push('', '✦ *𝗦𝗧𝗗𝗘𝗥𝗥*', `\`\`\`\n${error.slice(0, MAX_OUTPUT_LEN)}\n\`\`\``)
    }

    if (!output && !error) {
      lines.push('', '▷ _Process exited cleanly with no console output._')
    }

    await editOrReply(lines.join('\n'))
  } catch (err) {
    const duration = (performance.now() - startPerf).toFixed(1)
    logger.warn(`[run] execution error: ${err.message}`)

    if (err.killed || err.signal === 'SIGTERM') {
      await editOrReply(
        [
          '〘 ⏳ 〙 *𝗘𝗫𝗘𝗖𝗨𝗧𝗜𝗢𝗡 𝗧𝗜𝗠𝗘𝗢𝗨𝗧*',
          '',
          `> ◈ *Runtime:* ${runtime.label}`,
          `> ◈ *Limit:* ${EXEC_TIMEOUT_MS / 1000} Seconds`,
          '> ◈ *Status:* Process terminated automatically.'
        ].join('\n')
      )
    } else {
      const errMsg = String(err.stderr || err.stdout || err.message || 'Unknown error')
        .trim()
        .slice(0, MAX_OUTPUT_LEN)

      await editOrReply(
        [
          '〘 ✕ 〙 *𝗘𝗫𝗘𝗖𝗨𝗧𝗜𝗢𝗡 𝗙𝗔𝗜𝗟𝗘𝗗*',
          '',
          `> ◈ *Runtime:* ${runtime.label}`,
          `> ◈ *Duration:* ${duration} ms`,
          '',
          '✦ *𝗧𝗥𝗔𝗖𝗘𝗕𝗔𝗖𝗞*',
          `\`\`\`\n${errMsg}\n\`\`\``
        ].join('\n')
      )
    }
  } finally {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
    } catch {}
  }
}

handler.help = ['run <js|py|bash> <code>']
handler.tags = ['tools', 'owner']
handler.command = ['run', 'exec']
handler.owner = true

export default handler