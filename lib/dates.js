// dayjs helpers with timezone + relative time + duration support
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'
import timezone from 'dayjs/plugin/timezone.js'
import relativeTime from 'dayjs/plugin/relativeTime.js'
import duration from 'dayjs/plugin/duration.js'
import customParseFormat from 'dayjs/plugin/customParseFormat.js'

dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.extend(relativeTime)
dayjs.extend(duration)
dayjs.extend(customParseFormat)

export const TZ = process.env.BOT_TZ || 'Africa/Casablanca'

export const now = (tz = TZ) => dayjs().tz(tz)
export const format = (date = new Date(), fmt = 'YYYY-MM-DD HH:mm:ss', tz = TZ) => dayjs(date).tz(tz).format(fmt)
export const ago = (date) => dayjs(date).fromNow()
export const inFuture = (date) => dayjs(date).toNow()
export const diff = (a, b = new Date(), unit = 'second') => dayjs(a).diff(dayjs(b), unit)
export const uptime = (ms) => {
  const d = dayjs.duration(Math.max(0, ms))
  const days = Math.floor(d.asDays())
  return `${days ? days + 'd ' : ''}${d.hours()}h ${d.minutes()}m ${d.seconds()}s`
}
export const clock = (tz = TZ) => format(new Date(), 'HH:mm:ss', tz)
export const greeting = (tz = TZ) => {
  const h = now(tz).hour()
  return h < 12 ? 'صباح الخير' : h < 18 ? 'مساء الخير' : 'مساء النور'
}
export { dayjs }
