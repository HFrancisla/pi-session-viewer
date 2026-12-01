import { describe, expect, it } from 'vitest'
import type { SystemMessage } from '@earendil-works/pi-ai'
import type { ObservedSystemInstruction } from './types'
import { buildPromptComposition } from './prompt-composition'

function message(sections: Record<string, string>): SystemMessage {
  return { role: 'system', timestamp: 1, content: '', sections }
}

function reconstruct(instructions: readonly ObservedSystemInstruction[], parts: ReturnType<typeof buildPromptComposition>) {
  return instructions.map((_, instructionIndex) => parts
    .filter(part => part.instructionIndex === instructionIndex)
    .map(part => part.text)
    .join(''))
}

describe('buildPromptComposition', () => {
  it('角色从 system 转为 developer 时仍逐分区验证', () => {
    const instructions = [{ role: 'developer' as const, text: 'Base\n\n<rules>\nRules\n</rules>\n\n<docs>\nDocs\n</docs>' }]
    const parts = buildPromptComposition(instructions, message({
      preamble: 'Base',
      rules: '<rules>\nRules\n</rules>',
      docs: '<docs>\nDocs\n</docs>',
    }))

    expect(parts.filter(part => part.kind === 'section').map(part => part.name))
      .toEqual(['preamble', 'rules', 'docs'])
    expect(reconstruct(instructions, parts)).toEqual(instructions.map(instruction => instruction.text))
  })

  it('单个分区被删除时保留其余已验证分区', () => {
    const instructions = [{ role: 'developer' as const, text: 'Base\n\n<rules>\nRules\n</rules>\n\n<skills>\nSkills\n</skills>' }]
    const parts = buildPromptComposition(instructions, message({
      preamble: 'Base',
      rules: '<rules>\nRules\n</rules>',
      docs: '<docs>\nDocs\n</docs>',
      skills: '<skills>\nSkills\n</skills>',
    }))

    expect(parts.filter(part => part.kind === 'section').map(part => part.name))
      .toEqual(['preamble', 'rules', 'skills'])
    expect(parts.some(part => part.kind === 'section' && part.name === 'docs')).toBe(false)
    expect(reconstruct(instructions, parts)).toEqual(instructions.map(instruction => instruction.text))
  })

  it('修改过的分区保持为真实 instruction 文本，其他分区继续识别', () => {
    const changedDocs = '<docs>\nChanged docs\n</docs>'
    const instructions = [{ role: 'developer' as const, text: `Base\n\n${changedDocs}\n\n<skills>\nSkills\n</skills>` }]
    const parts = buildPromptComposition(instructions, message({
      preamble: 'Base',
      docs: '<docs>\nOriginal docs\n</docs>',
      skills: '<skills>\nSkills\n</skills>',
    }))

    expect(parts.filter(part => part.kind === 'section').map(part => part.name))
      .toEqual(['preamble', 'skills'])
    expect(parts.filter(part => part.kind === 'instruction').map(part => part.text).join(''))
      .toContain(changedDocs)
    expect(reconstruct(instructions, parts)).toEqual(instructions.map(instruction => instruction.text))
  })

  it('重复出现的候选分区不做猜测', () => {
    const instructions = [{ role: 'system' as const, text: 'Same\n\nSame' }]
    const parts = buildPromptComposition(instructions, message({ preamble: 'Same' }))
    expect(parts.some(part => part.kind === 'section')).toBe(false)
    expect(reconstruct(instructions, parts)).toEqual(['Same\n\nSame'])
  })
})
