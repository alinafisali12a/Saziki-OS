import figlet from 'figlet'
import config from '../config.js'

const COLORS = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m'
}

const color = (text, name) => {
  const code = COLORS[name]
  if (!code) return String(text)
  return `${code}${text}${COLORS.reset}`
}

const timestamp = () => {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const LABELS = {
  info: { text: 'INFO', color: 'cyan' },
  success: { text: 'SUCCESS', color: 'green' },
  error: { text: 'ERROR', color: 'red' },
  warning: { text: 'WARNING', color: 'yellow' },
  plugin: { text: 'PLUGIN', color: 'magenta' },
  debug: { text: 'DEBUG', color: 'gray' },
  connection: { text: 'CONN', color: 'blue' }
}

const write = (label, message, meta) => {
  const entry = LABELS[label] || LABELS.info
  const tag = color(`[${entry.text}]`, entry.color)
  const time = color(timestamp(), 'gray')
  const line = `${time} ${tag} ${message}`
  if (label === 'error') console.error(line)
  else console.log(line)
  if (meta !== undefined) {
    try {
      console.log(color(typeof meta === 'string' ? meta : JSON.stringify(meta, null, 2), 'dim'))
    } catch {
      console.log(String(meta))
    }
  }
}

const logger = {
  color,
  banner() {
    let art
    try {
      art = figlet.textSync(config.botName, { font: 'Standard', horizontalLayout: 'default' })
    } catch {
      art = config.botName
    }
    const lines = art.split('\n')
    const palette = ['cyan', 'blue', 'magenta', 'green']
    console.log('')
    lines.forEach((line, index) => {
      console.log(color(line, palette[index % palette.length]))
    })
    console.log(color('======================================================', 'gray'))
    console.log(`${color(' Name    :', 'white')} ${color(config.botName, 'bright')}`)
    console.log(`${color(' Version :', 'white')} ${color(config.version, 'bright')}`)
    console.log(`${color(' Runtime :', 'white')} Node ${process.version}`)
    console.log(`${color(' Prefix  :', 'white')} ${config.prefix}`)
    console.log(`${color(' Owner   :', 'white')} ${config.ownerNumbers.join(', ') || '-'}`)
    console.log(color('======================================================', 'gray'))
    console.log('')
  },
  info(message, meta) {
    write('info', message, meta)
  },
  success(message, meta) {
    write('success', message, meta)
  },
  error(message, meta) {
    write('error', message, meta)
  },
  warn(message, meta) {
    write('warning', message, meta)
  },
  warning(message, meta) {
    write('warning', message, meta)
  },
  plugin(message, meta) {
    write('plugin', message, meta)
  },
  debug(message, meta) {
    if (process.env.DEBUG) write('debug', message, meta)
  },
  connection(message, meta) {
    write('connection', message, meta)
  },
  section(title) {
    console.log('')
    console.log(color(`--- ${title} ---`, 'bright'))
  },
  raw(...args) {
    console.log(...args)
  }
}

export default logger
export { color, COLORS }
