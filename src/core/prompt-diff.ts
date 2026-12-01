import { diffArrays } from 'diff'

type DiffLineType = 'added' | 'removed' | 'unchanged'

const MAX_LINE_EDIT_DISTANCE = 2000

export interface DiffLine {
  type: DiffLineType
  text: string
  oldLineNumber?: number
  newLineNumber?: number
}

export function computeLineDiff(oldText: string, newText: string): {
  lines: DiffLine[]
  addedCount: number
  removedCount: number
  unchangedCount: number
} {
  const oldLines = oldText ? oldText.split('\n') : []
  const newLines = newText ? newText.split('\n') : []

  if (oldText === newText) {
    const lines: DiffLine[] = oldLines.map((text, idx) => ({
      type: 'unchanged',
      text,
      oldLineNumber: idx + 1,
      newLineNumber: idx + 1,
    }))
    return {
      lines,
      addedCount: 0,
      removedCount: 0,
      unchangedCount: lines.length,
    }
  }

  // 1. Common prefix
  let prefixCount = 0
  const maxPrefix = Math.min(oldLines.length, newLines.length)
  while (prefixCount < maxPrefix) {
    const oldLine = oldLines[prefixCount]
    const newLine = newLines[prefixCount]
    if (oldLine === undefined || newLine === undefined || oldLine !== newLine) break
    prefixCount += 1
  }

  // 2. Common suffix
  let suffixCount = 0
  const maxSuffix = Math.min(oldLines.length - prefixCount, newLines.length - prefixCount)
  while (suffixCount < maxSuffix) {
    const oldLine = oldLines[oldLines.length - 1 - suffixCount]
    const newLine = newLines[newLines.length - 1 - suffixCount]
    if (oldLine === undefined || newLine === undefined || oldLine !== newLine) break
    suffixCount += 1
  }

  const midOld = oldLines.slice(prefixCount, oldLines.length - suffixCount)
  const midNew = newLines.slice(prefixCount, newLines.length - suffixCount)

  // 3. Diff only the changed middle. JsDiff uses Myers rather than allocating
  // an O(m*n) matrix, which keeps large prompt comparisons from exhausting the
  // browser heap. For pathological rewrites, stop once the edit distance is too
  // large to be useful interactively and render the middle as one replacement.
  const changes = diffArrays(midOld, midNew, { maxEditLength: MAX_LINE_EDIT_DISTANCE })
  const midDiff: Array<{ type: DiffLineType; text: string }> = []
  if (changes) {
    for (const change of changes) {
      const type: DiffLineType = change.added ? 'added' : change.removed ? 'removed' : 'unchanged'
      for (const text of change.value) midDiff.push({ type, text })
    }
  } else {
    for (const text of midOld) midDiff.push({ type: 'removed', text })
    for (const text of midNew) midDiff.push({ type: 'added', text })
  }

  // 4. Assemble all lines and assign line numbers
  const allDiff: Array<{ type: DiffLineType; text: string }> = []
  for (const text of oldLines.slice(0, prefixCount)) {
    allDiff.push({ type: 'unchanged', text })
  }
  for (const item of midDiff) {
    allDiff.push(item)
  }
  for (const text of oldLines.slice(oldLines.length - suffixCount)) {
    allDiff.push({ type: 'unchanged', text })
  }

  let oldLineNum = 1
  let newLineNum = 1
  let addedCount = 0
  let removedCount = 0
  let unchangedCount = 0

  const lines: DiffLine[] = allDiff.map((item) => {
    if (item.type === 'added') {
      addedCount++
      return {
        type: 'added',
        text: item.text,
        newLineNumber: newLineNum++,
      }
    }
    if (item.type === 'removed') {
      removedCount++
      return {
        type: 'removed',
        text: item.text,
        oldLineNumber: oldLineNum++,
      }
    }
    unchangedCount++
    return {
      type: 'unchanged',
      text: item.text,
      oldLineNumber: oldLineNum++,
      newLineNumber: newLineNum++,
    }
  })

  return {
    lines,
    addedCount,
    removedCount,
    unchangedCount,
  }
}

export function formatDiffLineTooltip(
  line: DiffLine,
  labels?: { current?: string; baseline?: string }
): string | undefined {
  const currentLabel = labels?.current ?? '当前'
  const baselineLabel = labels?.baseline ?? '基准'

  if (line.type === 'added') {
    return line.newLineNumber ? `Line ${line.newLineNumber} (${currentLabel})` : undefined
  }
  if (line.type === 'removed') {
    return line.oldLineNumber ? `Line ${line.oldLineNumber} (${baselineLabel})` : undefined
  }
  const lineNum = line.newLineNumber ?? line.oldLineNumber
  return lineNum ? `Line ${lineNum}` : undefined
}
