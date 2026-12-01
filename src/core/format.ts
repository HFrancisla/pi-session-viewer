// 时间轴与事件详情共用的格式化工具。
import { isObject, stringValue } from './value'

export function messageContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  return content
    .map((block) => {
      if (!isObject(block)) return ''
      if (block.type === 'text') return stringValue(block.text) ?? ''
      if (block.type === 'thinking') return stringValue(block.thinking) ?? ''
      if (block.type === 'image') return `[Image ${stringValue(block.mimeType) ?? 'unknown format'}]`
      return ''
    })
    .filter(Boolean)
    .join('\n\n')
}

const clockFormatter = new Intl.DateTimeFormat('en-US', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})
const dateTimeFormatter = new Intl.DateTimeFormat('en-US', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export function formatClock(timestamp?: string): string {
  if (!timestamp) return 'Unknown time'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return 'Unknown time'
  return clockFormatter.format(date)
}

export function formatDateTime(timestamp?: string): string {
  if (!timestamp) return 'Unknown date'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return 'Unknown date'
  return dateTimeFormatter.format(date)
}

export function formatDuration(milliseconds?: number): string {
  if (milliseconds == null || milliseconds < 0 || !Number.isFinite(milliseconds)) return 'Unrecorded'
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`
  if (milliseconds < 10_000) return `${(milliseconds / 1000).toFixed(1)}s`
  const totalSeconds = Math.round(milliseconds / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`
}

const WHITESPACE = /\s/

/**
 * 按流式扫描的方式计算 `value.replace(/\s+/g, ' ').trim()` 的前缀。
 * 时间轴只需要最多 `max` 个字符，扫描到多一个字符即可确定是否加省略号，
 * 避免对很长的工具输出做完整的空白归一化。尾部空格只有在后面
 * 还有非空白字符时才加入，保持与 `trim()` 一致的结果。
 */
function compactPrefix(value: string, max: number): string {
  const length = value.length
  let index = 0
  while (index < length && WHITESPACE.test(value.charAt(index))) index += 1

  let compact = ''
  while (index < length) {
    if (WHITESPACE.test(value.charAt(index))) {
      while (index < length && WHITESPACE.test(value.charAt(index))) index += 1
      if (index < length) compact += ' '
    } else {
      compact += value.charAt(index)
      index += 1
    }
    if (compact.length > max) return compact
  }
  return compact
}

export function truncate(value: string, max = 92): string {
  const compact = compactPrefix(value, max)
  if (!compact) return 'No text content'
  return compact.length > max ? `${compact.slice(0, max)}…` : compact
}
