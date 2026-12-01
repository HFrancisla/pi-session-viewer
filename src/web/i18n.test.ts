import { describe, expect, it } from 'vitest'
import { localizeEventTitle } from './i18n'

describe('localizeEventTitle', () => {
  it('保留原型链同名的用户标题，而不是读取 Object.prototype', () => {
    expect(localizeEventTitle('constructor', 'zh-CN')).toBe('constructor')
    expect(localizeEventTitle('toString', 'zh-CN')).toBe('toString')
  })

  it('继续翻译 Viewer 自身生成的固定标题和模式标题', () => {
    expect(localizeEventTitle('System Prompt', 'zh-CN')).toBe('系统提示词')
    expect(localizeEventTitle('Unknown event: future_event', 'zh-CN')).toBe('未知事件：future_event')
  })
})
