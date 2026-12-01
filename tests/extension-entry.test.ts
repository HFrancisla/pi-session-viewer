import { describe, expect, it } from 'vitest'
import extension, { registerExtension } from '../src/extension/index'

describe('Pi package extension entrypoint', () => {
  it('registers capture hooks, the panel command, and shutdown cleanup on load', () => {
    const events: string[] = []
    const commands: string[] = []
    const pi = {
      on: (event: string) => { events.push(event) },
      registerCommand: (name: string) => { commands.push(name) },
    }

    extension(pi as never)

    expect(events).toEqual(expect.arrayContaining([
      'session_start',
      'session_tree',
      'turn_start',
      'before_provider_request',
      'turn_end',
      'agent_settled',
      'session_shutdown',
    ]))
    expect(commands).toEqual(['session-viewer'])
  })

  it('closes the panel controller when Pi emits session_shutdown', async () => {
    const handlers = new Map<string, (event: unknown, context: unknown) => unknown>()
    let stopCount = 0
    const pi = {
      on: (event: string, handler: (event: unknown, context: unknown) => unknown) => { handlers.set(event, handler) },
      registerCommand: () => {},
    }

    registerExtension(pi as never, {
      controller: {
        start: async () => ({ url: 'http://127.0.0.1:1/#token=x' }),
        stop: async () => { stopCount += 1 },
        getPanel: () => ({ url: 'http://127.0.0.1:1/#token=x' }),
      },
    })
    await handlers.get('session_shutdown')?.({}, {})

    expect(stopCount).toBe(1)
  })
})
