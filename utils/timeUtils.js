function pad(value) {
  return String(value).padStart(2, '0')
}

function toUtcParts(date) {
  return {
    year: date.getUTCFullYear(),
    month: pad(date.getUTCMonth() + 1),
    day: pad(date.getUTCDate()),
    hours: pad(date.getUTCHours()),
    minutes: pad(date.getUTCMinutes()),
    seconds: pad(date.getUTCSeconds())
  }
}

function toDate(input = new Date()) {
  if (input instanceof Date) return new Date(input.getTime())
  const date = new Date(input)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`无效时间: ${input}`)
  }
  return date
}

function formatDbDate(input = new Date()) {
  const date = toDate(input)
  const parts = toUtcParts(date)
  return [
    parts.year,
    parts.month,
    parts.day
  ].join('-') + ' ' + [
    parts.hours,
    parts.minutes,
    parts.seconds
  ].join(':')
}

function shiftDate(input = new Date(), { minutes = 0, hours = 0, days = 0 } = {}) {
  const date = toDate(input)
  const deltaMs = ((Number(days) || 0) * 24 * 60 * 60 * 1000)
    + ((Number(hours) || 0) * 60 * 60 * 1000)
    + ((Number(minutes) || 0) * 60 * 1000)
  return new Date(date.getTime() + deltaMs)
}

function minutesAgo(minutes, from = new Date()) {
  return formatDbDate(shiftDate(from, { minutes: -Math.abs(Number(minutes) || 0) }))
}

function hoursAgo(hours, from = new Date()) {
  return formatDbDate(shiftDate(from, { hours: -Math.abs(Number(hours) || 0) }))
}

function daysAgo(days, from = new Date()) {
  return formatDbDate(shiftDate(from, { days: -Math.abs(Number(days) || 0) }))
}

// ==================== 交易时区 ====================
// DB 内所有时间统一按 UTC 字符串存储；但“当日”“今天”这类业务日界必须按交易时区计算，
// 否则在 Asia/Shanghai 下日界会落在本地 16:00，导致当日额度窗口错位。
const DEFAULT_TRADING_TIMEZONE = 'Asia/Shanghai'

function getTradingTimeZone() {
  const configured = String(process.env.TRADING_TIMEZONE || '').trim()
  return configured || DEFAULT_TRADING_TIMEZONE
}

function getZonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
  const parts = {}
  formatter.formatToParts(date).forEach(part => {
    if (part.type !== 'literal') parts[part.type] = part.value
  })
  const hour = Number(parts.hour)
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    // 某些环境在 hour12:false 下会把午夜格式化为 24 点
    hour: Number.isFinite(hour) && hour === 24 ? 0 : hour,
    minute: Number(parts.minute),
    second: Number(parts.second)
  }
}

// 指定时刻在该时区的偏移量（毫秒）
function getTimeZoneOffsetMs(date, timeZone) {
  const parts = getZonedParts(date, timeZone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  const truncated = date.getTime() - date.getMilliseconds()
  return asUtc - truncated
}

// 把“某时区的某个墙上时间”换算成对应的 UTC 时刻
function zonedWallClockToUtc(year, month, day, timeZone) {
  const utcBase = Date.UTC(year, month - 1, day, 0, 0, 0)
  let candidate = utcBase
  // 迭代两次以覆盖夏令时切换日
  for (let i = 0; i < 2; i++) {
    candidate = utcBase - getTimeZoneOffsetMs(new Date(candidate), timeZone)
  }
  return new Date(candidate)
}

// 把时刻对齐到交易时区的整点/整日，返回 DB 使用的 UTC 字符串
// 用于保证金趋势的聚合分桶：日桶必须按本地日对齐，否则跨时区看会错位
function getBucketStart(input = new Date(), bucketType = 'hour', timeZone = getTradingTimeZone()) {
  const date = toDate(input)
  const isDay = String(bucketType || '').toLowerCase() === 'day'
  try {
    const parts = getZonedParts(date, timeZone)
    const dayStart = zonedWallClockToUtc(parts.year, parts.month, parts.day, timeZone)
    if (isDay) return formatDbDate(dayStart)
    return formatDbDate(new Date(dayStart.getTime() + parts.hour * 60 * 60 * 1000))
  } catch (error) {
    // 时区非法时退回本机时区，保证聚合任务不中断
    if (global.errorLogger) {
      global.errorLogger('交易时区配置无效，聚合分桶退回本机时区:', timeZone, error?.message || error)
    }
    const fallback = toDate(date)
    if (isDay) {
      fallback.setHours(0, 0, 0, 0)
    } else {
      fallback.setMinutes(0, 0, 0)
    }
    return formatDbDate(fallback)
  }
}

// 交易时区下的“今天 00:00”，返回 DB 使用的 UTC 字符串
function startOfToday(input = new Date(), timeZone = getTradingTimeZone()) {
  const date = toDate(input)
  try {
    const parts = getZonedParts(date, timeZone)
    return formatDbDate(zonedWallClockToUtc(parts.year, parts.month, parts.day, timeZone))
  } catch (error) {
    // 时区配置非法时退回本机时区，避免阻断主流程
    if (global.errorLogger) {
      global.errorLogger('交易时区配置无效，已退回本机日界:', timeZone, error?.message || error)
    }
    const fallback = toDate(date)
    fallback.setHours(0, 0, 0, 0)
    return formatDbDate(fallback)
  }
}

module.exports = {
  DEFAULT_TRADING_TIMEZONE,
  getTradingTimeZone,
  getZonedParts,
  getBucketStart,
  startOfToday,
  formatDbDate,
  shiftDate,
  minutesAgo,
  hoursAgo,
  daysAgo
}
