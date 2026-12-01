import type { SystemMessage } from '@earendil-works/pi-ai'
import type { ObservedSystemInstruction, PromptCompositionPart } from './types'

interface SectionCandidate {
  name: string
  content: string
}

interface SectionMatch extends SectionCandidate {
  instructionIndex: number
  start: number
  end: number
}

function boundaryOccurrences(text: string, fragment: string): Array<{ start: number; end: number }> {
  if (fragment.length === 0) return []
  const matches: Array<{ start: number; end: number }> = []
  let from = 0
  while (from <= text.length - fragment.length) {
    const start = text.indexOf(fragment, from)
    if (start < 0) break
    const end = start + fragment.length
    const beforeBoundary = start === 0 || text.slice(start - 2, start) === '\n\n'
    const afterBoundary = end === text.length || text.slice(end, end + 2) === '\n\n'
    if (beforeBoundary && afterBoundary) matches.push({ start, end })
    from = start + Math.max(1, fragment.length)
  }
  return matches
}

function uniqueSectionMatches(
  instructions: readonly ObservedSystemInstruction[],
  message: SystemMessage | undefined,
): SectionMatch[] {
  const candidates: SectionCandidate[] = Object.entries(message?.sections ?? {}).flatMap(([name, content]) =>
    typeof content === 'string' && content.length > 0 ? [{ name, content }] : [])

  const unique = candidates.flatMap((candidate) => {
    const occurrences = instructions.flatMap((instruction, instructionIndex) =>
      boundaryOccurrences(instruction.text, candidate.content).map(({ start, end }) => ({
        ...candidate,
        instructionIndex,
        start,
        end,
      })))
    return occurrences.length === 1 ? occurrences : []
  })

  // 两个原生分区若竞争同一段文本，则都不声称已经验证，避免把重复内容误归类。
  return unique.filter((match, index) => !unique.some((other, otherIndex) =>
    index !== otherIndex
    && match.instructionIndex === other.instructionIndex
    && match.start < other.end
    && other.start < match.end))
}

/**
 * 用实际 Provider 指令作为完整事实，只把能与原生 section 原文唯一、精确、边界对齐的片段标记为已验证分区。
 * 其余文本原样保留为 instruction part；纯分区间空白也保留在数据中，UI 可选择不单独展示。
 */
export function buildPromptComposition(
  instructions: readonly ObservedSystemInstruction[],
  message?: SystemMessage,
): PromptCompositionPart[] {
  const matches = uniqueSectionMatches(instructions, message)
  return instructions.flatMap((instruction, instructionIndex) => {
    const ordered = matches
      .filter(match => match.instructionIndex === instructionIndex)
      .sort((left, right) => left.start - right.start)
    const parts: PromptCompositionPart[] = []
    let cursor = 0

    for (const match of ordered) {
      if (match.start > cursor) {
        parts.push({
          kind: 'instruction',
          text: instruction.text.slice(cursor, match.start),
          role: instruction.role,
          instructionIndex,
        })
      }
      parts.push({
        kind: 'section',
        name: match.name,
        content: match.content,
        text: instruction.text.slice(match.start, match.end),
        role: instruction.role,
        instructionIndex,
      })
      cursor = match.end
    }

    if (cursor < instruction.text.length || instruction.text.length === 0 && parts.length === 0) {
      parts.push({
        kind: 'instruction',
        text: instruction.text.slice(cursor),
        role: instruction.role,
        instructionIndex,
      })
    }
    return parts
  })
}
