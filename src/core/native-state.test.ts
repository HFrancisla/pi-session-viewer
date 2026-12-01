import assert from 'node:assert/strict'
import { expect, it } from 'vitest'
import { replayBranchState } from './native-state'
import { parseSessionJsonl } from './session-parser'
import { buildSessionView } from './session-view'

const TEST_SESSION_START = Date.parse('2026-01-01T10:00:00.000Z')

function currentSessionJsonl(rows: Record<string, unknown>[]): string {
  return rows.map((row, index) => {
    const timestamp = new Date(TEST_SESSION_START + index * 1_000).toISOString()
    return JSON.stringify(row.type === 'session'
      ? { version: 3, timestamp, cwd: '/work/demo', ...row }
      : { timestamp, ...row })
  }).join('\n')
}

it('按分支历史位置重放原生分区、工具及压缩检查点，并在 Assistant 缺少观测时生成 Native fallback', () => {
  const constrainedSampling = { type: 'json_schema', strict: 'prefer' }
  const tool = { name: 'read', description: 'old', parameters: {}, constrainedSampling }
  const rows = [
    {type:'session',id:'session'},
    {type:'message',id:'u',parentId:null,message:{role:'user',content:'hello'}},
    {type:'message',id:'s',parentId:'u',message:{role:'system',timestamp:1,content:'base',sections:{custom:'exact'},toolsAdded:[tool]}},
    {type:'message',id:'a',parentId:'s',message:{role:'assistant',content:[{type:'toolCall',id:'call',name:'read',arguments:{}}]}},
    {type:'message',id:'d',parentId:'a',message:{role:'system',timestamp:2,content:'',sections:{custom:null,next:'new'},toolsRemoved:[{name:'read'}]}},
    {type:'message',id:'r',parentId:'d',message:{role:'toolResult',toolCallId:'call',toolName:'read',content:'ok'}},
    {type:'compaction',id:'c',parentId:'r',summary:'compact'},
    {type:'message',id:'empty',parentId:'c',message:{role:'system',timestamp:3,content:''}},
    {type:'message',id:'sibling',parentId:'s',message:{role:'system',timestamp:4,content:'',sections:{custom:'sibling'}}},
  ]
  const parsed = parseSessionJsonl(currentSessionJsonl(rows))
  const view = buildSessionView(parsed,'empty')
  const history = replayBranchState(view.branchEntries)
  expect(history.get('u')?.state).toBeUndefined()
  expect(history.get('s')?.state?.message.sections).toEqual({custom:'exact'})
  expect(view.events.find(e=>e.entryId==='a')?.toolDefinition).toBeUndefined()
  expect(view.events.find(e=>e.entryId==='r')?.toolDefinition).toBeUndefined()
  expect(history.get('d')?.state?.message.sections).toEqual({next:'new'})
  expect(history.get('d')?.state?.previous?.message.sections).toEqual({custom:'exact'})
  expect(history.get('c')?.state).toBeUndefined()
  expect(history.get('empty')?.state?.message.content).toBe('')
  expect(history.get('empty')?.state?.previous?.entryId).toBe('d')
  expect(view.events.filter(e=>e.kind==='system-prompt')).toMatchObject([{
    entryId:'a', title:'Pi Native Prompt', effectiveState:{prompt:{source:'native-fallback'}},
  }])
  const sibling = buildSessionView(parsed,'sibling')
  expect(replayBranchState(sibling.branchEntries).get('sibling')?.state?.message.sections).toEqual({custom:'sibling'})
})

it('仅在关联的 Assistant 及其声明区间使用补充来源，拒绝跨分支和失败关联', () => {
  const tool = { name: 'read', description: 'one', parameters: {} }
  const source = { path: '/extension/one.ts', source: 'local' }
  const message = (id:string, parentId:string|null, message:object) => ({type:'message',id,parentId,message})
  const assistant = (id:string,parentId:string,stopReason='toolUse') => message(id,parentId,{role:'assistant',stopReason,content:[{type:'toolCall',name:'read',id:'call-'+id,arguments:{}}]})
  const obs = (id:string,parentId:string,anchorEntryId:string,assistantEntryId:string,sourceInfo:unknown) => ({
    type:'custom',customType:'pi-session-viewer.observation',id,parentId,
    data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId,assistantEntryId,system:{kind:'unknown'},tools:{kind:'native'},toolSources:[{name:'read',sourceInfo}]},
  })
  const rows = [
    {type:'session',id:'session'},
    message('s',null,{role:'system',timestamp:1,content:'',toolsAdded:[tool]}),
    assistant('a','s'),
    message('u','a',{role:'user',content:'next'}),
    assistant('b','u'),
    obs('o','b','u','b',source),
    assistant('c','o'),
    message('d','c',{role:'system',timestamp:2,content:'',toolsAdded:[{...tool,description:'two'}]}),
    assistant('e','d'),
    assistant('bad','e','aborted'),
    obs('bad-o','bad','e','bad',source),
    assistant('f','bad-o'),
    obs('cross','f','o','f',source),
    {type:'compaction',id:'checkpoint',parentId:'cross',summary:'summary',systemMessage:{role:'system',timestamp:3,content:'',sections:{checkpoint:'kept'},toolsAdded:[tool]}},
    assistant('g','checkpoint'),
    assistant('sibling','a'),
  ]
  const parsed = parseSessionJsonl(currentSessionJsonl(rows))
  const view = buildSessionView(parsed,'g')
  const call = (id:string) => view.events.find(e=>e.entryId===id && e.kind==='tool-call')
  expect(call('a')?.toolDefinition?.sourceInfo).toBeUndefined()
  expect(call('b')?.toolDefinition?.sourceInfo).toEqual(source)
  expect(call('c')?.toolDefinition?.sourceInfo).toBeUndefined()
  expect(call('e')?.toolDefinition).toBeUndefined()
  expect(call('bad')?.toolDefinition?.sourceInfo).toBeUndefined()
  expect(call('f')?.toolDefinition?.sourceInfo).toBeUndefined()
  expect(call('g')?.toolDefinition?.sourceInfo).toBeUndefined()
  expect(call('g')?.persistedState?.message.sections).toEqual({checkpoint:'kept'})
  expect(view.events.some(e=>['o','bad-o','cross'].includes(e.entryId))).toBe(false)
  expect(buildSessionView(parsed,'sibling').events.find(e=>e.entryId==='sibling')?.toolDefinition?.sourceInfo).toBeUndefined()
})

it('只为可靠请求观测产生工具定义行，原生声明与压缩检查点不冒充请求态', () => {
  const constrainedSampling = { type: 'json_schema', strict: 'prefer' }
  const read = { name: 'read', description: 'one', parameters: {}, constrainedSampling }
  const rows = [
    {type:'session',id:'session'},
    {type:'message',id:'s',parentId:null,message:{role:'system',timestamp:1,content:'',toolsAdded:[read]}},
    {type:'message',id:'p',parentId:'s',message:{role:'system',timestamp:2,content:'',sections:{note:'x'}}},
    {type:'message',id:'a',parentId:'p',message:{role:'assistant',content:[{type:'toolCall',id:'call',name:'read',arguments:{}}]}},
    {type:'custom',id:'o',parentId:'a',customType:'pi-session-viewer.observation',data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId:'p',assistantEntryId:'a',system:{kind:'unknown'},tools:{kind:'native'},toolSources:[{name:'read',sourceInfo:{path:'builtin:read'}}]}},
    {type:'message',id:'d',parentId:'o',message:{role:'system',timestamp:3,content:'',toolsRemoved:[{name:'read'}]}},
    {type:'compaction',id:'c',parentId:'d',summary:'summary',systemMessage:{role:'system',timestamp:4,content:'',toolsAdded:[read]}},
  ]
  const parsed = parseSessionJsonl(currentSessionJsonl(rows))
  const view = buildSessionView(parsed)
  const tools = view.events.filter(event=>event.kind==='tool-definitions')
  expect(tools.map(event=>event.entryId)).toEqual(['a'])
  const toolEvent = tools[0]
  assert.ok(toolEvent, 'expected the observed tool definition event')
  const toolDefinition = toolEvent.toolDefinitions?.[0]
  assert.ok(toolDefinition, 'expected the read tool definition')
  expect(toolEvent.raw).toBe(parsed.entries.find(entry=>entry.id==='o')?.raw)
  expect(toolDefinition.sourceInfo).toEqual({path:'builtin:read'})
  expect(toolDefinition.constrainedSampling).toEqual(constrainedSampling)
  expect(view.events.find(event=>event.kind==='tool-call')?.toolDefinition?.sourceInfo).toEqual({path:'builtin:read'})
})

it('工具来源只绑定可靠请求，不从原生声明反向制造请求事实', () => {
  const tool = (name: string) => ({name, description: name, parameters: {}})
  const builtin = {path: 'builtin:read', source: 'builtin'}
  const extension = {path: '/extensions/custom/read.ts', source: 'local'}
  const write = {path: '/extensions/custom/write.ts', source: 'local'}
  const later = {path: '/extensions/later/read.ts', source: 'local'}
  const msg = (id:string, parentId:string|null, message:object) => ({type:'message',id,parentId,message})
  const system = (id:string, parentId:string|null, added:object[], removed:object[] = []) =>
    msg(id,parentId,{role:'system',timestamp:1,content:'',toolsAdded:added,toolsRemoved:removed})
  const assistant = (id:string,parentId:string,name='read',stopReason='toolUse') =>
    msg(id,parentId,{role:'assistant',stopReason,content:[{type:'toolCall',name,id:'call-'+id,arguments:{}}]})
  const obs = (id:string,parentId:string,anchorEntryId:string,assistantEntryId:string,toolSources:object[]) =>
    ({type:'custom',customType:'pi-session-viewer.observation',id,parentId,
      data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId,assistantEntryId,system:{kind:'unknown'},tools:{kind:'native'},toolSources}})
  const source = (name:string,sourceInfo:unknown) => ({name,sourceInfo})
  const rows = [
    {type:'session',id:'session'},
    system('s',null,[tool('read'),tool('write')]),
    msg('u','s',{role:'user',content:'hello'}),
    {type:'custom',id:'meta',parentId:'u',customType:'duration',data:1},
    assistant('a','meta'),
    obs('o','a','u','a',[source('read',builtin),source('write',write)]),
    assistant('a2','o'),
    obs('o2','a2','o','a2',[source('read',later),source('write',write)]),
    system('d','o2',[tool('read')]), // 同 schema 重声明也必须切断旧来源
    system('e','d',[tool('read')]), // d 尚未参与任何请求即被替换
    assistant('b','e'),
    obs('o3','b','e','b',[source('read',extension),source('write',write)]),
    system('remove','o3',[],[{name:'read'}]),
    system('readd','remove',[tool('read')]),
    assistant('c','readd'),
    {type:'compaction',id:'cp',parentId:'c',summary:'summary',systemMessage:{role:'system',timestamp:2,content:'',toolsAdded:[tool('read'),tool('write')]}},
    assistant('cp-a','cp'),
    obs('cp-o','cp-a','cp','cp-a',[source('read',later),source('write',write)]),
    {type:'compaction',id:'no-cp',parentId:'cp-o',summary:'summary'},
    system('after-cp','no-cp',[tool('read')]),
    assistant('last','after-cp'),
    // 兄弟分支使用不同来源，不能污染主分支。
    assistant('sib','u'),
    obs('sib-o','sib','u','sib',[source('read',extension)]),
  ]
  const parsed = parseSessionJsonl(currentSessionJsonl(rows))
  const view = buildSessionView(parsed,'last')
  const definition = (id:string,name:string) => view.events.find(e=>e.entryId===id && e.kind==='tool-definitions')?.toolDefinitions?.find(t=>t.name===name)?.sourceInfo
  const call = (id:string) => view.events.find(e=>e.entryId===id && e.kind==='tool-call')?.toolDefinition?.sourceInfo
  expect(view.events.filter(e=>e.kind==='tool-definitions').map(e=>e.entryId)).toEqual(['a','c','cp-a','last'])
  expect(view.events.find(e=>e.entryId==='c' && e.kind==='tool-definitions')).toMatchObject({
    title:'Pi Native Tool Definitions', effectiveState:{tools:{source:'native-fallback'}},
  })
  expect(view.events.find(e=>e.entryId==='cp-a' && e.kind==='tool-definitions')?.title).toBe('Tool Definitions')
  expect(view.events.find(e=>e.entryId==='last' && e.kind==='tool-definitions')?.title).toBe('Pi Native Tool Definitions')
  expect(definition('a','read')).toEqual(builtin)
  expect(definition('a','write')).toEqual(write)
  expect(call('a')).toEqual(builtin)
  expect(call('a2')).toEqual(later)
  expect(call('b')).toEqual(extension)
  expect(call('c')).toBeUndefined()
  expect(call('cp-a')).toEqual(later)
  expect(call('last')).toBeUndefined()
  const sibling = buildSessionView(parsed,'sib-o').events.find(e=>e.entryId==='sib' && e.kind==='tool-definitions')
  expect(sibling?.toolDefinitions?.find(t=>t.name==='read')?.sourceInfo).toEqual(extension)
  expect(sibling?.toolDefinitions?.find(t=>t.name==='write')?.sourceInfo).toBeUndefined()
  expect(buildSessionView(parsed,'a').events.find(e=>e.kind==='tool-definitions')?.title).toBe('Pi Native Tool Definitions')
})

it('首次请求失败、缺少观测或观测关联不明确时，不给工具定义补写来源', () => {
  const tool = {name:'read',description:'read',parameters:{}}
  const message = (id:string,parentId:string|null,message:object) => ({type:'message',id,parentId,message})
  const assistant = (id:string,parentId:string,stopReason='stop') => message(id,parentId,{role:'assistant',stopReason,content:[]})
  const obs = (id:string,parentId:string,anchorEntryId:string,assistantEntryId:string,toolSources:object[] = [{name:'read',sourceInfo:{path:'builtin:read'}}]) =>
    ({type:'custom',customType:'pi-session-viewer.observation',id,parentId,
      data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId,assistantEntryId,system:{kind:'unknown'},tools:{kind:'native'},toolSources}})
  const base = [
    {type:'session',id:'session'},
    message('s',null,{role:'system',timestamp:1,content:'',toolsAdded:[tool]}),
    message('u','s',{role:'user',content:'hello'}),
  ]
  const cases = [
    { rows:[assistant('a','u','error'),obs('o','a','u','a')], expected:1 },
    { rows:[assistant('a','u','aborted'),obs('o','a','u','a')], expected:1 },
    { rows:[assistant('a','u'),assistant('b','a'),obs('o','b','a','b')], expected:2 },
    { rows:[assistant('a','u'),obs('o','a','u','a'),obs('o2','o','u','a')], expected:1 },
    { rows:[assistant('a','u'),obs('o','a','missing','a')], expected:1 },
    { rows:[assistant('a','u'),obs('o','a','u','a',[{name:'read',sourceInfo:{path:'builtin:read'}},{name:'read',sourceInfo:{path:'/extension/read.ts'}}])], expected:1 },
  ]
  for (const { rows, expected } of cases) {
    const view = buildSessionView(parseSessionJsonl(currentSessionJsonl([...base,...rows])))
    expect(view.events.filter(e=>e.kind==='tool-definitions')).toHaveLength(expected)
  }
})

it('来源明确撤销时，下一声明使用未知来源且既往调用与定义保持原值', () => {
  const tool = (name:string) => ({name,description:name,parameters:{}})
  const original = {path:'builtin:read',source:'builtin'}
  const rows = [
    {type:'session',id:'session'},
    {type:'message',id:'s',parentId:null,message:{role:'system',timestamp:1,content:'',toolsAdded:[tool('read')]}},
    {type:'message',id:'a',parentId:'s',message:{role:'assistant',content:[{type:'toolCall',id:'call-a',name:'read',arguments:{}}]}},
    {type:'custom',id:'o',parentId:'a',customType:'pi-session-viewer.observation',data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId:'s',assistantEntryId:'a',system:{kind:'unknown'},tools:{kind:'native'},toolSources:[{name:'read',sourceInfo:original}]}},
    {type:'message',id:'d',parentId:'o',message:{role:'system',timestamp:2,content:'',toolsAdded:[tool('write')]}},
    {type:'message',id:'b',parentId:'d',message:{role:'assistant',content:[{type:'toolCall',id:'call-b',name:'read',arguments:{}}]}},
    {type:'custom',id:'o2',parentId:'b',customType:'pi-session-viewer.observation',data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId:'d',assistantEntryId:'b',system:{kind:'unknown'},tools:{kind:'native'},toolSources:[{name:'read',sourceInfo:null}]}},
    {type:'message',id:'r',parentId:'o2',message:{role:'toolResult',toolCallId:'call-a',toolName:'read',content:'ok'}},
  ]
  const view = buildSessionView(parseSessionJsonl(currentSessionJsonl(rows)))
  const definition = (id:string) => view.events.find(e=>e.entryId===id && e.kind==='tool-definitions')?.toolDefinitions?.find(t=>t.name==='read')?.sourceInfo
  const call = (id:string) => view.events.find(e=>e.entryId===id && e.kind==='tool-call')?.toolDefinition?.sourceInfo
  expect(definition('a')).toEqual(original)
  expect(call('a')).toEqual(original)
  expect(definition('b')).toBeUndefined()
  expect(call('b')).toBeUndefined()
  expect(view.events.find(e=>e.entryId==='r')?.toolDefinition?.sourceInfo).toEqual(original)
})

it('历史 Diff baseline 只沿连续同证据类型传播，Request 与 Native fallback 切换时重置', () => {
  const nativeTool = { name: 'read', description: 'native read', parameters: {} }
  const observedTool = { name: 'read', description: 'observed read', parameters: {}, request: { name: 'read', description: 'observed read', parameters: {} } }
  const message = (id:string,parentId:string|null,message:object) => ({type:'message',id,parentId,message})
  const observation = (id:string,parentId:string,anchorEntryId:string,assistantEntryId:string,prompt:string,tools:unknown) => ({
    type:'custom', id, parentId, customType:'pi-session-viewer.observation',
    data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId,assistantEntryId,
      system:{kind:'value',value:[{role:'system',text:prompt}]},tools},
  })
  const rows = [
    {type:'session',id:'session'},
    message('s',null,{role:'system',timestamp:1,content:'native prompt',toolsAdded:[nativeTool]}),
    message('u1','s',{role:'user',content:'one'}),
    message('a1','u1',{role:'assistant',content:[]}),
    observation('o1','a1','u1','a1','observed one',{kind:'value',value:[observedTool]}),
    message('u2','o1',{role:'user',content:'two'}),
    message('a2','u2',{role:'assistant',content:[]}),
    {type:'custom',id:'o2',parentId:'a2',customType:'pi-session-viewer.observation',data:{schemaVersion:2,piVersion:'1.7.0',anchorEntryId:'u2',assistantEntryId:'a2',system:{kind:'unknown'},tools:{kind:'unknown'}}},
    message('u3','o2',{role:'user',content:'three'}),
    message('a3','u3',{role:'assistant',content:[]}),
    observation('o3','a3','u3','a3','observed one',{kind:'value',value:[observedTool]}),
    message('u4','o3',{role:'user',content:'four'}),
    message('a4','u4',{role:'assistant',content:[]}),
    observation('o4','a4','u4','a4','observed four',{kind:'value',value:[{...observedTool,description:'observed four'}]}),
  ]
  const parsed = parseSessionJsonl(currentSessionJsonl(rows))
  const history = replayBranchState(parsed.entries)

  expect(history.get('a1')?.effectiveState?.previousPrompt).toBeUndefined()
  expect(history.get('a1')?.effectiveState?.previousTools).toBeUndefined()
  expect(history.get('a2')?.effectiveState).toMatchObject({
    prompt:{source:'native-fallback'}, tools:{source:'native-fallback'},
  })
  expect(history.get('a2')?.effectiveState?.previousPrompt).toBeUndefined()
  expect(history.get('a2')?.effectiveState?.previousTools).toBeUndefined()
  expect(history.get('a3')?.effectiveState?.previousPrompt).toBeUndefined()
  expect(history.get('a3')?.effectiveState?.previousTools).toBeUndefined()
  expect(history.get('a4')?.effectiveState?.previousPrompt).toMatchObject({text:'observed one',source:'observation'})
  expect(history.get('a4')?.effectiveState?.previousTools).toMatchObject({source:'observation'})
})
