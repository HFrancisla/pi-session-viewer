import type { RawObject, ToolDeclarationWithSource } from './types'
import { sanitizeToolForApi } from './tool-provenance'
import { sameJson } from './value'

export type ToolDefinitionChange =
  | { type: 'added'; name: string; current: RawObject }
  | { type: 'removed'; name: string; previous: RawObject }
  | { type: 'changed'; name: string; previous: RawObject; current: RawObject }

/** 按工具名比较 Provider/Pi API 声明；注册来源元数据不属于工具声明 Diff。 */
export function diffToolDefinitions(
  previous: readonly ToolDeclarationWithSource[],
  current: readonly ToolDeclarationWithSource[],
): ToolDefinitionChange[] {
  const previousByName = new Map(previous.map(tool => [tool.name, sanitizeToolForApi(tool)]))
  const currentByName = new Map(current.map(tool => [tool.name, sanitizeToolForApi(tool)]))
  const changes: ToolDefinitionChange[] = []

  for (const tool of current) {
    const currentValue = currentByName.get(tool.name)
    if (currentValue === undefined) throw new Error(`Current tool definition ${tool.name} is missing from its index.`)
    const previousValue = previousByName.get(tool.name)
    if (!previousValue) {
      changes.push({ type: 'added', name: tool.name, current: currentValue })
    } else if (!sameJson(previousValue, currentValue)) {
      changes.push({ type: 'changed', name: tool.name, previous: previousValue, current: currentValue })
    }
  }
  for (const tool of previous) {
    if (!currentByName.has(tool.name)) {
      const previousValue = previousByName.get(tool.name)
      if (previousValue === undefined) throw new Error(`Previous tool definition ${tool.name} is missing from its index.`)
      changes.push({ type: 'removed', name: tool.name, previous: previousValue })
    }
  }
  return changes
}
