import { describe, expect, it } from 'vitest'
import { formatDuration, messageContentText, truncate } from './format'

describe('formatDuration', () => {
  it('formats millisecond and second ranges without changing existing precision', () => {
    expect(formatDuration(undefined)).toBe('Unrecorded')
    expect(formatDuration(Number.NaN)).toBe('Unrecorded')
    expect(formatDuration(-1)).toBe('Unrecorded')
    expect(formatDuration(999)).toBe('999 ms')
    expect(formatDuration(1_234)).toBe('1.2s')
    expect(formatDuration(12_345)).toBe('12s')
  })

  it('carries rounded seconds into minutes instead of rendering 60 seconds', () => {
    expect(formatDuration(59_400)).toBe('59s')
    expect(formatDuration(59_500)).toBe('1m 0s')
    expect(formatDuration(119_900)).toBe('2m 0s')
    expect(formatDuration(125_400)).toBe('2m 5s')
  })
})

describe('messageContentText', () => {
  it('renders supported provider message blocks consistently', () => {
    expect(messageContentText([
      { type: 'text', text: 'answer' },
      { type: 'thinking', thinking: 'reasoning' },
      { type: 'image', mimeType: 'image/png' },
      { type: 'image' },
      { type: 'toolCall', name: 'read' },
    ])).toBe('answer\n\nreasoning\n\n[Image image/png]\n\n[Image unknown format]')
  })

  it('keeps strings and ignores unsupported values', () => {
    expect(messageContentText('plain text')).toBe('plain text')
    expect(messageContentText({ type: 'text', text: 'not an array' })).toBe('')
  })
})

/** The output `truncate` must keep producing, written the slow way. */
function reference(value: string, max = 92): string {
  const compact = value.replace(/\s+/g, ' ').trim()
  if (!compact) return 'No text content'
  return compact.length > max ? `${compact.slice(0, max)}…` : compact
}

describe('truncate', () => {
  const cases: Array<[string, number?]> = [
    [''],
    ['   '],
    ['\n\t  \r\n'],
    ['hello'],
    ['  hello   world  '],
    ['a'.repeat(91)],
    ['a'.repeat(92)],
    // Truncation boundary: the cut lands inside a whitespace run.
    [`${'a'.repeat(90)}    b`],
    // Content that is exactly `max` once collapsed, so no ellipsis is added.
    [`${'a'.repeat(92)}    `],
    [`${'a'.repeat(92)}    b`],
    [`a${' '.repeat(200)}b`, 4],
    [`a b${' '.repeat(50)}`, 3],
    ['line one\nline two\nline three', 10],
    ['unicode ✓ 换行\n\t mixed', 12],
    ['\u00a0leading nbsp', 8],
    ['x'.repeat(50), 0],
  ]

  it.each(cases)('matches the whole-string normalization for %j (max %s)', (value, max) => {
    expect(truncate(value, max)).toBe(reference(value, max))
  })

  it('stops reading once the kept prefix is decided', () => {
    let highestRead = -1
    const guarded = {
      length: 10_000_000,
      charAt(index: number) {
        highestRead = Math.max(highestRead, index)
        if (index > 100) throw new Error('truncate scanned beyond the required prefix')
        return 'a'
      },
    } as unknown as string

    expect(truncate(guarded)).toBe(`${'a'.repeat(92)}…`)
    expect(highestRead).toBeLessThanOrEqual(92)
  })
})
