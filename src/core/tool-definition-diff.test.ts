import { describe, expect, it } from 'vitest'
import { diffToolDefinitions } from './tool-definition-diff'

describe('diffToolDefinitions', () => {
  it('按工具名区分新增、删除和声明变化，并忽略注册来源变化', () => {
    const previous = [
      { name: 'read', description: 'read', parameters: { type: 'object' }, sourceInfo: { path: 'builtin:read' } },
      { name: 'bash', description: 'old bash', parameters: { type: 'object' } },
      { name: 'gone', description: 'gone', parameters: {} },
    ]
    const current = [
      { name: 'read', description: 'read', parameters: { type: 'object' }, sourceInfo: { path: '/ext/read.ts' } },
      { name: 'bash', description: 'new bash', parameters: { type: 'object' } },
      { name: 'web', description: 'web', parameters: {} },
    ]

    expect(diffToolDefinitions(previous, current).map(change => [change.type, change.name])).toEqual([
      ['changed', 'bash'],
      ['added', 'web'],
      ['removed', 'gone'],
    ])
  })
})
