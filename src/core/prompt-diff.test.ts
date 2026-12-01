import { describe, expect, it } from 'vitest'
import { computeLineDiff, formatDiffLineTooltip } from './prompt-diff'

describe('computeLineDiff', () => {
  it('preserves line numbers across unchanged, removed, and added lines', () => {
    const result = computeLineDiff('alpha\nbeta\ngamma', 'alpha\ndelta\ngamma')

    expect(result).toMatchObject({ addedCount: 1, removedCount: 1, unchangedCount: 2 })
    expect(result.lines).toEqual([
      { type: 'unchanged', text: 'alpha', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'removed', text: 'beta', oldLineNumber: 2 },
      { type: 'added', text: 'delta', newLineNumber: 2 },
      { type: 'unchanged', text: 'gamma', oldLineNumber: 3, newLineNumber: 3 },
    ])
  })

  it('handles empty and identical prompts without synthetic blank lines', () => {
    expect(computeLineDiff('', '')).toEqual({ lines: [], addedCount: 0, removedCount: 0, unchangedCount: 0 })
    expect(computeLineDiff('same', 'same').lines).toEqual([
      { type: 'unchanged', text: 'same', oldLineNumber: 1, newLineNumber: 1 },
    ])
  })

  it('bounds work for very different large prompts while preserving the full text', () => {
    const oldLines = Array.from({ length: 1001 }, (_, index) => `old-${index}`)
    const newLines = Array.from({ length: 1001 }, (_, index) => `new-${index}`)
    const result = computeLineDiff(oldLines.join('\n'), newLines.join('\n'))

    expect(result).toMatchObject({ addedCount: 1001, removedCount: 1001, unchangedCount: 0 })
    expect(result.lines.filter(line => line.type === 'removed').map(line => line.text)).toEqual(oldLines)
    expect(result.lines.filter(line => line.type === 'added').map(line => line.text)).toEqual(newLines)
  })
})

describe('formatDiffLineTooltip', () => {
  it('describes the line number on the side where the line exists', () => {
    expect(formatDiffLineTooltip({ type: 'added', text: 'new', newLineNumber: 4 })).toBe('Line 4 (当前)')
    expect(formatDiffLineTooltip({ type: 'removed', text: 'old', oldLineNumber: 3 }, {
      current: 'current', baseline: 'baseline',
    })).toBe('Line 3 (baseline)')
    expect(formatDiffLineTooltip({ type: 'unchanged', text: 'same', oldLineNumber: 2, newLineNumber: 2 })).toBe('Line 2')
  })
})
