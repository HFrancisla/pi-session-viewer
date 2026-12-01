import assert from 'node:assert/strict'
import { describe, expect, it } from 'vitest'
import { registerSessionViewerCommand } from '../src/extension/commands'
import { createServerController } from '../src/extension/server-controller'
import type { SessionViewerPanel, ServerController } from '../src/extension/server-controller'

interface RegisteredCommand {
  handler: (args: string, context: unknown) => Promise<void>
}

interface WidgetUpdate {
  key: string
  content: string[] | undefined
  placement?: string
}

function commandContext(
  notifications: string[],
  widgets: WidgetUpdate[],
  cwd?: string,
  sessionDir = '/runtime/pi-sessions',
): unknown {
  return {
    cwd,
    sessionManager: { getSessionDir: () => sessionDir },
    ui: {
      notify: (message: string) => notifications.push(message),
      theme: {
        fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
      },
      setWidget: (key: string, content: string[] | undefined, options?: { placement?: string }) => {
        widgets.push({
          key,
          content,
          ...(options?.placement !== undefined ? { placement: options.placement } : {}),
        })
      },
    },
  }
}

function register(controller: ServerController): RegisteredCommand {
  const registrations = new Map<string, RegisteredCommand>()
  registerSessionViewerCommand({
    registerCommand: (name, command) => registrations.set(name, command as RegisteredCommand),
  }, controller)
  const command = registrations.get('session-viewer')
  if (!command) throw new Error('session-viewer command was not registered')
  return command
}

describe('/session-viewer command', () => {
  it('starts on the runtime session root and shows a fixed coloured address above the editor', async () => {
    const notifications: string[] = []
    const widgets: WidgetUpdate[] = []
    const cwd = '/workspace/pi-session-viewer'
    const token = 'a'.repeat(43)
    let serverCwd: string | undefined
    let serverRoot: string | undefined
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      createToken: () => token,
      startServer: async (options) => {
        serverCwd = options.currentCwd
        serverRoot = options.sessionRoot
        return {
          token,
          url: 'http://127.0.0.1:43210',
          close: async () => {},
        }
      },
    })

    await register(controller).handler('on', commandContext(notifications, widgets, cwd))

    expect(serverCwd).toBe(cwd)
    expect(serverRoot).toBe('/runtime/pi-sessions')
    expect(notifications).toEqual([])
    expect(widgets).toHaveLength(1)
    const widget = widgets[0]
    assert.ok(widget, 'expected the session-viewer status widget')
    const widgetContent = widget.content?.[0]
    assert.ok(widgetContent, 'expected status text in the widget')
    expect(widget).toMatchObject({ key: 'session-viewer', placement: 'aboveEditor' })
    expect(widgetContent).toContain('<accent>◆ Session Viewer</accent>')
    expect(widgetContent).toContain(`<warning>http://127.0.0.1:43210/#token=${token}</warning>`)
    expect(widgetContent).toContain('/session-viewer hide')
  })

  it('defaults to on when called without arguments', async () => {
    const notifications: string[] = []
    const widgets: WidgetUpdate[] = []
    const panel: SessionViewerPanel = {
      url: 'http://127.0.0.1:43210/#token=token',
    }
    let starts = 0
    const controller: ServerController = {
      start: async () => { starts += 1; return panel },
      stop: async () => {},
      getPanel: () => panel,
    }
    const command = register(controller)

    await command.handler('', commandContext(notifications, widgets))
    await command.handler('   ', commandContext(notifications, widgets))

    expect(starts).toBe(2)
    expect(widgets).toHaveLength(2)
    expect(notifications).toEqual([])
  })

  it('hides and restores the address without stopping or restarting the viewer', async () => {
    const notifications: string[] = []
    const widgets: WidgetUpdate[] = []
    const panel: SessionViewerPanel = {
      url: 'http://127.0.0.1:43210/#token=token',
    }
    let running = false
    let starts = 0
    let stops = 0
    const controller: ServerController = {
      start: async () => { starts += 1; running = true; return panel },
      stop: async () => { stops += 1; running = false },
      getPanel: () => running ? panel : undefined,
    }
    const command = register(controller)
    const context = commandContext(notifications, widgets)

    await command.handler('on', context)
    await command.handler('hide', context)
    await command.handler('show', context)

    expect(starts).toBe(1)
    expect(stops).toBe(0)
    const [hiddenWidget, restoredWidget] = widgets.slice(1)
    assert.ok(hiddenWidget, 'expected the hidden widget update')
    assert.ok(restoredWidget, 'expected the restored widget update')
    const restoredContent = restoredWidget.content?.[0]
    assert.ok(restoredContent, 'expected the restored widget address')
    expect(hiddenWidget).toEqual({ key: 'session-viewer', content: undefined })
    expect(restoredContent).toContain(panel.url)
    expect(notifications).toEqual([])

    await command.handler('off', context)

    expect(stops).toBe(1)
    expect(widgets.at(-1)).toEqual({ key: 'session-viewer', content: undefined, placement: undefined })
    expect(notifications).toEqual([])
  })

  it('uses the host widget API without intercepting other extensions', async () => {
    const notifications: string[] = []
    const widgets: WidgetUpdate[] = []
    const panel: SessionViewerPanel = {
      url: 'http://127.0.0.1:43210/#token=token',
    }
    const controller: ServerController = {
      start: async () => panel,
      stop: async () => {},
      getPanel: () => panel,
    }
    const context = commandContext(notifications, widgets) as {
      ui: {
        setWidget: (key: string, content: string[] | undefined, options?: { placement?: string }) => void
      }
    }
    const command = register(controller)
    const originalSetWidget = context.ui.setWidget

    await command.handler('on', context)
    expect(context.ui.setWidget).toBe(originalSetWidget)

    context.ui.setWidget('subagent-async', ['async subagent'], { placement: 'aboveEditor' })
    expect(widgets.map(({ key }) => key)).toEqual(['session-viewer', 'subagent-async'])
  })

  it('does not start the server when show is requested while stopped', async () => {
    const notifications: string[] = []
    const widgets: WidgetUpdate[] = []
    let starts = 0
    const controller: ServerController = {
      start: async () => { starts += 1; throw new Error('unexpected start') },
      stop: async () => {},
      getPanel: () => undefined,
    }

    await register(controller).handler('show', commandContext(notifications, widgets))

    expect(starts).toBe(0)
    expect(widgets).toEqual([])
    expect(notifications).toEqual(['Viewer is not running. Run /session-viewer on first.'])
  })

  it('returns usage for an unknown argument without changing server state', async () => {
    const notifications: string[] = []
    const widgets: WidgetUpdate[] = []
    let starts = 0
    let stops = 0
    const controller: ServerController = {
      start: async () => { starts += 1; throw new Error('not used') },
      stop: async () => { stops += 1 },
      getPanel: () => undefined,
    }

    await register(controller).handler('restart', commandContext(notifications, widgets))

    expect(starts).toBe(0)
    expect(stops).toBe(0)
    expect(widgets).toEqual([])
    expect(notifications).toEqual(['Usage: /session-viewer on | off | show | hide'])
  })
})
