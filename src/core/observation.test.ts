import { expect, it } from 'vitest'
import { readObservation } from './observation'

it('只接受当前请求观测格式并保留空值、原生标记、引用和未知字段', () => {
  const raw = {
    type: 'custom',
    customType: 'pi-session-viewer.observation',
    data: {
      schemaVersion: 2,
      piVersion: '1.7.0',
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [] },
      tools: { kind: 'reference', entryId: 'older-observation' },
      toolSources: [{ name: 'read', sourceInfo: null }],
    },
  }

  expect(readObservation(raw)?.system).toEqual({ kind: 'value', value: [] })
  expect(readObservation(raw)?.tools).toEqual({ kind: 'reference', entryId: 'older-observation' })
  expect(readObservation({
    ...raw,
    data: { ...raw.data, system: { kind: 'native' }, tools: { kind: 'unknown' } },
  })).toBeDefined()
})

it('piVersion 是可选诊断元数据，缺失时不影响请求事实解析', () => {
  const raw = {
    type: 'custom',
    customType: 'pi-session-viewer.observation',
    data: {
      schemaVersion: 2,
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [{ role: 'system', text: 'observed system' }] },
      tools: { kind: 'value', value: [] },
    },
  }

  expect(readObservation(raw)).toEqual({
    schemaVersion: 2,
    anchorEntryId: 'u',
    assistantEntryId: 'a',
    system: raw.data.system,
    tools: raw.data.tools,
  })
  expect(readObservation({
    ...raw,
    data: { ...raw.data, piVersion: '1.7.0' },
  })?.piVersion).toBe('1.7.0')
})

it('存在但无效的 piVersion 会使 observation 记录失效', () => {
  const base = {
    type: 'custom',
    customType: 'pi-session-viewer.observation',
    data: {
      schemaVersion: 2,
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [] },
      tools: { kind: 'value', value: [] },
    },
  }

  expect(readObservation({ ...base, data: { ...base.data, piVersion: '' } })).toBeUndefined()
  expect(readObservation({ ...base, data: { ...base.data, piVersion: '   ' } })).toBeUndefined()
  expect(readObservation({ ...base, data: { ...base.data, piVersion: 170 } })).toBeUndefined()
})

it('拒绝缺失身份、未知顶层字段和非当前 observation 结构', () => {
  const data = {
    schemaVersion: 2,
    anchorEntryId: 'u',
    assistantEntryId: 'a',
    system: { kind: 'value', value: [] },
    tools: { kind: 'value', value: [] },
  }
  const raw = { type: 'custom', customType: 'pi-session-viewer.observation', data }

  expect(readObservation({ ...raw, data: { ...data, anchorEntryId: ' ' } })).toBeUndefined()
  expect(readObservation({ ...raw, data: { ...data, assistantEntryId: '' } })).toBeUndefined()
  expect(readObservation({ ...raw, data: { ...data, unexpectedField: 'unexpected' } })).toBeUndefined()
})

it('不支持的版本被拒绝，损坏字段只让对应请求事实降级为未知', () => {
  const base = {
    type: 'custom',
    customType: 'pi-session-viewer.observation',
  }
  expect(readObservation({
    ...base,
    data: { schemaVersion: 3, piVersion: '1.7.0', anchorEntryId: 'u', assistantEntryId: 'a' },
  })).toBeUndefined()

  const badSystem = readObservation({
    ...base,
    data: {
      schemaVersion: 2,
      piVersion: '1.7.0',
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [{ role: 'user', text: 'not a system instruction' }] },
      tools: { kind: 'value', value: [] },
    },
  })
  expect(badSystem?.system).toEqual({ kind: 'unknown' })
  expect(badSystem?.tools).toEqual({ kind: 'value', value: [] })

  const badTools = readObservation({
    ...base,
    data: {
      schemaVersion: 2,
      piVersion: '1.7.0',
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [{ role: 'system', text: 'known' }] },
      tools: { kind: 'value', value: [{ name: 'read' }] },
    },
  })
  expect(badTools?.system).toEqual({ kind: 'value', value: [{ role: 'system', text: 'known' }] })
  expect(badTools?.tools).toEqual({ kind: 'unknown' })

  const invalidToolShape = readObservation({
    ...base,
    data: {
      schemaVersion: 2,
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [] },
      tools: { kind: 'value', value: [{ name: 'read', request: { name: 'read' }, unexpectedSchema: {} }] },
    },
  })
  expect(invalidToolShape?.tools).toEqual({ kind: 'unknown' })

  for (const request of [
    {},
    { name: 'write' },
    { type: 'function', function: { name: 'write' } },
    { type: 'custom', custom: { name: 'write' } },
  ]) {
    const invalidRequestIdentity = readObservation({
      ...base,
      data: {
        schemaVersion: 2,
        anchorEntryId: 'u',
        assistantEntryId: 'a',
        system: { kind: 'value', value: [] },
        tools: { kind: 'value', value: [{ name: 'read', request }] },
      },
    })
    expect(invalidRequestIdentity?.tools).toEqual({ kind: 'unknown' })
  }

  for (const request of [
    { name: 'read' },
    { type: 'function', function: { name: 'read' } },
    { type: 'custom', custom: { name: 'read' } },
  ]) {
    const validRequestIdentity = readObservation({
      ...base,
      data: {
        schemaVersion: 2,
        anchorEntryId: 'u',
        assistantEntryId: 'a',
        system: { kind: 'value', value: [] },
        tools: { kind: 'value', value: [{ name: 'read', request }] },
      },
    })
    expect(validRequestIdentity?.tools).toEqual({ kind: 'value', value: [{ name: 'read', request }] })
  }

  const blankReference = readObservation({
    ...base,
    data: {
      schemaVersion: 2,
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [{ role: 'system', text: 'known' }] },
      tools: { kind: 'reference', entryId: '   ' },
    },
  })
  expect(blankReference?.system).toEqual({ kind: 'value', value: [{ role: 'system', text: 'known' }] })
  expect(blankReference?.tools).toEqual({ kind: 'unknown' })
})

it('损坏或冲突的工具来源只丢弃来源，不使请求状态失效', () => {
  const raw = {
    type: 'custom',
    customType: 'pi-session-viewer.observation',
    data: {
      schemaVersion: 2,
      piVersion: '1.7.0',
      anchorEntryId: 'u',
      assistantEntryId: 'a',
      system: { kind: 'value', value: [{ role: 'system', text: 'known' }] },
      tools: { kind: 'value', value: [] },
    },
  }

  expect(readObservation({
    ...raw,
    data: { ...raw.data, toolSources: [{ name: 42, sourceInfo: null }] },
  })).toMatchObject({ system: raw.data.system, tools: raw.data.tools })
  expect(readObservation({
    ...raw,
    data: {
      ...raw.data,
      toolSources: [
        { name: 'read', sourceInfo: { path: 'builtin:read' } },
        { name: 'read', sourceInfo: { path: '/duplicate/read.ts' } },
      ],
    },
  })?.toolSources).toBeUndefined()
  expect(readObservation({
    ...raw,
    data: {
      ...raw.data,
      toolSources: [{ name: 'read', sourceInfo: { path: 'builtin:read', unexpectedField: true } }],
    },
  })?.toolSources).toBeUndefined()
})
