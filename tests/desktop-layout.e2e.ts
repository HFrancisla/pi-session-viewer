import { expect, test } from './helpers/playwright'

test('keeps the workspace inside the viewport at supported desktop widths', async ({ page }) => {
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()

  for (const width of [1024, 1180, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 850 })
    const geometry = await page.evaluate(() => ({
      viewport: window.innerWidth,
      content: document.documentElement.scrollWidth,
      inspectorPosition: (() => {
        const inspector = document.querySelector('.inspector')
        if (!inspector) throw new Error('Expected the inspector to be rendered.')
        return getComputedStyle(inspector).position
      })(),
    }))
    expect(geometry.content, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(geometry.viewport)
    expect(geometry.inspectorPosition).toBe('static')
  }
})

test('makes every inspector tab usable on desktop and supports arrow-key navigation', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 740 })
  await page.goto('/#token=dev-token')
  await page.locator('.event-row.event--system-prompt').first().click()

  for (const name of ['Overview', 'Composition', 'Content', 'Diff', 'Raw']) {
    const tab = page.getByRole('tab', { name, exact: true })
    await expect(tab).toBeVisible()
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(tab).toHaveAttribute('aria-controls', 'inspector-tabpanel')
    await expect(page.locator('#inspector-tabpanel')).toHaveAttribute('aria-labelledby', await tab.getAttribute('id') ?? '')
  }

  await page.getByRole('tab', { name: 'Content' }).click()
  await page.getByRole('tab', { name: 'Content' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Diff' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('End')
  await expect(page.getByRole('tab', { name: 'Raw' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Home')
  await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')

  await page.getByRole('tab', { name: 'Diff' }).click()
  for (const kind of ['tool-definitions', 'user', 'assistant', 'thinking', 'tool-call', 'tool-result']) {
    await page.locator(`.event-row.event--${kind}`).first().click()
    await expect(page.locator('.inspector [role="tab"]')).toHaveText(['Overview', 'Content', 'Raw'])
    await expect(page.getByRole('tab', { name: 'Content' })).toHaveAttribute('aria-selected', 'true')
  }
})

test('shows event metadata, the session title, and Diff actions without clipping', async ({ page }) => {
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()

  for (const width of [1024, 1280]) {
    await page.setViewportSize({ width, height: 844 })
    await expect(page.locator('.header-session-info')).toContainText('工具配对演示')
    const clippedMetadata = await page.locator('.event-char-count, .event-context-mark').evaluateAll((elements) =>
      elements.filter((element) => {
        const rect = element.getBoundingClientRect()
        return rect.width > 0 && (rect.left < 0 || rect.right > innerWidth + 1)
      }).map((element) => element.textContent),
    )
    expect(clippedMetadata, `clipped event metadata at ${width}px`).toEqual([])

    await page.locator('.event-row.event--system-prompt').first().click()
    await page.getByRole('tab', { name: 'Diff' }).click()
    const toolbarBounds = await page.locator('.diff-view .content-header-toolbar').evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
    }))
    expect(toolbarBounds.scroll).toBeLessThanOrEqual(toolbarBounds.client)
    await expect(page.getByRole('button', { name: 'Copy Diff' })).toBeVisible()
    await expect(page.getByRole('group', { name: 'Baseline' })).toBeVisible()
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('.event-row.event--system-prompt').first().click()
  await page.getByRole('tab', { name: 'Diff' }).click()
  const desktopToolbar = page.locator('.diff-view .content-header-toolbar')
  expect(await desktopToolbar.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    await desktopToolbar.evaluate((element) => element.clientWidth),
  )
})

test('preserves the last session and provides a dismissible error when JSONL import fails', async ({ page }) => {
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  const originalTitle = await page.locator('.header-session strong').first().innerText()

  await page.locator('input[type="file"]').setInputFiles({
    name: 'invalid.jsonl',
    mimeType: 'application/json',
    buffer: Buffer.from('not a Pi session'),
  })

  const error = page.locator('.main-stage .action-error-strip[role="alert"]')
  await expect(error).toContainText('This file does not contain a Pi Session header')
  await expect(page.locator('.header-session strong').first()).toHaveText(originalTitle)
  await expect(page.locator('.event-row').first()).toBeVisible()
  await expect(page.locator('.inspector-heading p')).toHaveText('System Prompt')
  await error.getByRole('button', { name: 'Dismiss' }).click()
  await expect(error).toHaveCount(0)
})

test('does not fabricate a copyable path for a browser-imported session', async ({ page }) => {
  await page.goto('/#token=dev-token')
  const pathCopy = page.locator('.header-session .header-path-copy')
  await expect(pathCopy).toBeEnabled()

  await page.locator('input[type="file"]').setInputFiles('tests/fixtures/sessions/demo/demo.jsonl')

  await expect(pathCopy).toBeDisabled()
  await expect(pathCopy).toHaveAttribute('title', 'Copy session path')
})

test('keeps filtering controls discoverable and shows a copy error when clipboard access is denied', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('Clipboard access denied') } },
    })
  })
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Current Project (1)' })).toHaveText('Current (1)')
  await expect(page.getByRole('button', { name: 'Select all' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Event filter' }).getByRole('checkbox')).toHaveCount(8)

  await page.locator('.header-session .header-path-copy').click()
  await expect(page.locator('.copy-status-toast')).toHaveText('Copy failed')
  await page.locator('.event-row').first().click()
  await page.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Copy', exact: true })).toHaveAttribute('data-copy-status', 'error')
  await expect(page.locator('.copy-status-toast')).toHaveCount(1)
  await expect(page.locator('.header-path-copy')).toHaveAttribute('data-copy-status', 'idle')
  await page.locator('.event-row.event--system-prompt').first().click()
  await page.getByRole('tab', { name: 'Diff' }).click()
  await expect(page.locator('.copy-status-toast')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Previous snapshot' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Vanilla \(/ })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Copy Diff' }).click()
  await expect(page.getByRole('button', { name: 'Copy Diff' })).toHaveAttribute('data-copy-status', 'error')
})

test('wraps import errors and keeps the branch label legible at minimum desktop width', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 740 })
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  const branch = page.locator('#branch-select')
  expect(await branch.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThanOrEqual(140)
  await expect(page.locator('.event-time').first()).toHaveCSS('font-size', '11px')

  await page.locator('input[type="file"]').setInputFiles({
    name: 'invalid.jsonl', mimeType: 'application/json', buffer: Buffer.from('not a Pi session'),
  })
  const error = page.locator('.action-error-strip')
  await expect(error).toContainText('This file does not contain a Pi Session header')
  const measurements = await error.locator('span').evaluate((element) => ({
    contentWidth: element.scrollWidth, visibleWidth: element.clientWidth, whiteSpace: getComputedStyle(element).whiteSpace,
  }))
  expect(measurements.whiteSpace).not.toBe('nowrap')
  expect(measurements.contentWidth).toBeLessThanOrEqual(measurements.visibleWidth + 1)
  const closeButton = error.getByRole('button', { name: 'Dismiss' })
  expect(await closeButton.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThanOrEqual(32)
  await closeButton.click()
  await expect(error).toHaveCount(0)
})

test('shows a direct offline JSONL entry point when the panel token is missing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 })
  const apiCalls: string[] = []
  page.on('request', (request) => { if (request.url().includes('/api/')) apiCalls.push(request.url()) })
  await page.goto('/')
  await expect(page.locator('.load-state h1')).toHaveText('Panel access token required')
  await expect(page.locator('.load-state-actions')).toContainText('open a local Pi session file')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'invalid.jsonl', mimeType: 'application/json', buffer: Buffer.from('invalid'),
  })
  await expect(page.locator('.load-state h1')).toHaveText('Failed to open session')
  await expect(page.locator('.load-state')).toContainText('This file does not contain a Pi Session header')
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('.load-state-actions').getByRole('button', { name: 'Open JSONL' }).click(),
  ])
  await chooser.setFiles('tests/fixtures/sessions/demo/demo.jsonl')
  await expect(page.locator('.event-row').first()).toBeVisible()
  await expect(page.locator('.load-state')).toHaveCount(0)
  expect(apiCalls).toEqual([])
})

test('uses compact session facts, quieter metadata, and singular catalog copy', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  await expect(page.locator('.sidebar-heading p')).toHaveText('1 in project')
  await expect(page.locator('.session-summary > div').first().locator('strong')).toHaveCSS('font-size', '12px')
  await expect(page.locator('.session-summary > div').last().locator('strong')).toHaveCSS('font-size', '12px')
  await expect(page.locator('.event-char-count').first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.setViewportSize({ width: 1024, height: 740 })
  const metrics = await page.evaluate(() => ({ viewport: innerWidth, pageWidth: document.documentElement.scrollWidth }))
  expect(metrics.pageWidth).toBeLessThanOrEqual(metrics.viewport)
})


test('offline native fallback stays explicit while an empty observed request prompt remains authoritative', async ({ page }) => {
  const timestamp = '2026-01-01T10:00:00.000Z'
  const lines = [
    { type: 'session', version: 3, id: 'offline-native', timestamp, cwd: '/work/demo' },
    { type: 'message', id: 'user', parentId: null, timestamp, message: { role: 'user', content: 'Hello' } },
    { type: 'message', id: 'system', parentId: 'user', timestamp, message: { role: 'system', timestamp: 1, content: '', sections: { custom_section: 'exact text' } } },
    { type: 'message', id: 'assistant', parentId: 'system', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] } },
    { type: 'custom', id: 'obs', parentId: 'assistant', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'system', assistantEntryId: 'assistant',
      system: { kind: 'value', value: [] },
      tools: { kind: 'unknown' },
    } },
  ].map(entry => JSON.stringify(entry)).join('\n')
  const apiRequests: string[] = []
  page.on('request', request => { if (request.url().includes('/api/')) apiRequests.push(request.url()) })
  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles({ name: 'native.jsonl', mimeType: 'application/json', buffer: Buffer.from(lines) })
  await expect(page.locator('.event-row.event--system-prompt')).toHaveCount(1)
  const nativeTools = page.locator('.event-row[data-event-id="assistant:native-tool-definitions"]')
  await expect(nativeTools).toHaveCount(1)
  await expect(page.locator('.event-row[data-event-id="system:system-context"]')).toHaveCount(0)
  const inspector = page.locator('.inspector')
  await page.locator('.event-row.event--user').click()
  await expect(inspector.locator('[role="tab"]')).toHaveText(['Overview', 'Content', 'Raw'])
  await page.getByRole('tab', { name: 'Overview' }).click()
  await expect(inspector.locator('.event-facts dt').filter({hasText: /^System prompt$/})).toHaveCount(0)
  await expect(inspector.locator('.overview-composition, .state-section, .prompt-composition')).toHaveCount(0)
  await nativeTools.click()
  await expect(page.locator('.inspector-heading p')).toHaveText('Pi Native Tool Definitions')
  await expect(inspector.locator('.native-fallback-notice')).toContainText('may differ from what was sent to the Provider')
  await page.getByRole('tab', { name: 'Raw' }).click()
  await expect(inspector.locator('pre')).toContainText('"id": "system"')
  await page.locator('.event-row[data-event-id="assistant:observed-system-prompt"]').click()
  await page.getByRole('tab', { name: 'Content' }).click()
  await expect(inspector.locator('.content-body-wrap pre')).toHaveText('Explicitly recorded empty prompt')
  await expect(inspector.locator('.native-fallback-notice')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Composition' }).click()
  await expect(inspector.locator('.prompt-composition pre')).toContainText('Explicitly recorded empty prompt')
  await expect(inspector).not.toContainText('Supplemental observation')
  expect(apiRequests).toEqual([])
})

test('请求观测确认原生分区时 Composition 不重复完整提示词', async ({ page }) => {
  const timestamp = '2026-01-01T10:00:00.000Z'
  const lines = [
    { type: 'session', version: 3, id: 'verified-composition', timestamp, cwd: '/work/demo' },
    { type: 'message', id: 'system', parentId: null, timestamp, message: {
      role: 'system', timestamp: 1, content: '', sections: { preamble: 'Base', docs: '<docs>\nDocs\n</docs>' },
    } },
    { type: 'message', id: 'user-1', parentId: 'system', timestamp, message: { role: 'user', content: 'First' } },
    { type: 'message', id: 'assistant-1', parentId: 'user-1', timestamp, message: {
      role: 'assistant', content: [{ type: 'text', text: 'First reply' }],
    } },
    { type: 'custom', id: 'observation-1', parentId: 'assistant-1', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-1', assistantEntryId: 'assistant-1',
      system: { kind: 'value', value: [{ role: 'system', text: 'Temporary request prompt' }] },
      tools: { kind: 'unknown' },
    } },
    { type: 'message', id: 'user-2', parentId: 'observation-1', timestamp, message: { role: 'user', content: 'Second' } },
    { type: 'message', id: 'assistant-2', parentId: 'user-2', timestamp, message: {
      role: 'assistant', content: [{ type: 'text', text: 'Second reply' }],
    } },
    { type: 'custom', id: 'observation-2', parentId: 'assistant-2', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-2', assistantEntryId: 'assistant-2',
      system: { kind: 'native' },
      tools: { kind: 'unknown' },
    } },
  ].map(entry => JSON.stringify(entry)).join('\n')

  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'verified-composition.jsonl',
    mimeType: 'application/json',
    buffer: Buffer.from(lines),
  })
  await page.locator('.event-row[data-event-id="assistant-2:observed-system-prompt"]').click()
  await page.getByRole('tab', { name: 'Composition' }).click()
  const sections = page.locator('.inspector .prompt-composition .inspector-section pre')
  await expect(sections).toHaveCount(2)
  await expect(sections.nth(0)).toHaveText('Base')
  await expect(sections.nth(1)).toHaveText('<docs>\nDocs\n</docs>')
  await expect(page.locator('.inspector .prompt-composition .inspector-section-title').nth(1)).toContainText('docs')
})

test('developer 请求删除单个原生分区时 Composition 仍保留其余已验证分区', async ({ page }) => {
  const timestamp = '2026-01-01T10:00:00.000Z'
  const lines = [
    { type: 'session', version: 3, id: 'partial-composition', timestamp, cwd: '/work/demo' },
    { type: 'message', id: 'system', parentId: null, timestamp, message: {
      role: 'system', timestamp: 1, content: '', sections: { preamble: 'Base', docs: 'Docs', skills: 'Skills' },
    } },
    { type: 'message', id: 'user', parentId: 'system', timestamp, message: { role: 'user', content: 'First' } },
    { type: 'message', id: 'assistant', parentId: 'user', timestamp, message: {
      role: 'assistant', content: [{ type: 'text', text: 'Reply' }],
    } },
    { type: 'custom', id: 'observation', parentId: 'assistant', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user', assistantEntryId: 'assistant',
      system: { kind: 'value', value: [{ role: 'developer', text: 'Base\n\nSkills' }] },
      tools: { kind: 'unknown' },
    } },
  ].map(entry => JSON.stringify(entry)).join('\n')

  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'partial-composition.jsonl',
    mimeType: 'application/json',
    buffer: Buffer.from(lines),
  })
  await page.locator('.event-row[data-event-id="assistant:observed-system-prompt"]').click()
  await page.getByRole('tab', { name: 'Composition' }).click()
  const sections = page.locator('.inspector .prompt-composition .inspector-section')
  await expect(sections).toHaveCount(2)
  await expect(sections.nth(0).locator('.inspector-section-title')).toContainText('Base Template')
  await expect(sections.nth(0).locator('pre')).toHaveText('Base')
  await expect(sections.nth(1).locator('.inspector-section-title')).toContainText('skills')
  await expect(sections.nth(1).locator('pre')).toHaveText('Skills')
  await expect(page.locator('.inspector')).not.toContainText('Docs')
  await expect(page.locator('.inspector')).not.toContainText('Developer instruction')
})

test('仅有请求观测提示词时 Diff 仍提供 Vanilla 基准', async ({ page }) => {
  const timestamp = '2026-01-01T10:00:00.000Z'
  const lines = [
    { type: 'session', version: 3, id: 'observed-only-diff', timestamp, cwd: '/work/demo' },
    { type: 'message', id: 'user', parentId: null, timestamp, message: { role: 'user', content: 'Hello' } },
    { type: 'message', id: 'assistant', parentId: 'user', timestamp, message: {
      role: 'assistant', content: [{ type: 'text', text: 'Reply' }],
    } },
    { type: 'custom', id: 'observation', parentId: 'assistant', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user', assistantEntryId: 'assistant',
      system: { kind: 'value', value: [{ role: 'system', text: 'Observed request prompt' }] },
      tools: { kind: 'unknown' },
    } },
  ].map(entry => JSON.stringify(entry)).join('\n')

  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'observed-only-diff.jsonl',
    mimeType: 'application/json',
    buffer: Buffer.from(lines),
  })
  await page.locator('.event-row[data-event-id="assistant:observed-system-prompt"]').click()
  await page.getByRole('tab', { name: 'Diff' }).click()
  await expect(page.getByRole('button', { name: /^Vanilla \(/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.diff-table')).toBeVisible()
  await expect(page.locator('.diff-row--added').filter({ hasText: 'Observed request prompt' })).toBeVisible()
})

test('可靠请求观测可复用原生分区，并按真实请求状态展示组成、工具定义和差异', async ({ page }) => {
  const timestamp = '2026-01-01T10:00:00.000Z'
  const tools = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'codemode', 'web_enable', 'subagent', 'contact_supervisor', 'bg_wait', 'skill', 'ask_user_question', 'subagent_supervisor']
    .map(name => ({ name, description: 'A native tool declaration', parameters: { type: 'object' } }))
  const lines = [
    { type: 'session', version: 3, id: 'inspector-layout', timestamp, cwd: '/work/demo' },
    { type: 'message', id: 'native-first', parentId: null, timestamp, message: { role: 'system', timestamp: 1, content: '', sections: { preamble: 'Base', tools: 'Tools', rules: 'Rules before', docs: 'Docs', project_context: 'Project', skills: 'Skills', cwd: '/work/demo', advertised_subagents: 'Agents', mcp_servers: 'MCP' }, toolsAdded: tools } },
    { type: 'message', id: 'user-1', parentId: 'native-first', timestamp, message: { role: 'user', content: 'First' } },
    { type: 'message', id: 'assistant-1', parentId: 'user-1', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] } },
    { type: 'custom', id: 'observation-1', parentId: 'assistant-1', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-1', assistantEntryId: 'assistant-1',
      system: { kind: 'native' }, tools: { kind: 'native' },
    } },
    { type: 'message', id: 'native-next', parentId: 'observation-1', timestamp, message: { role: 'system', timestamp: 2, content: '', sections: { rules: 'Rules after', mcp_servers: null, custom_section: 'Exact custom text' } } },
    { type: 'message', id: 'user-2', parentId: 'native-next', timestamp, message: { role: 'user', content: 'Second' } },
    { type: 'message', id: 'assistant-2', parentId: 'user-2', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'Second reply' }] } },
    { type: 'custom', id: 'observation-2', parentId: 'assistant-2', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-2', assistantEntryId: 'assistant-2',
      system: { kind: 'native' }, tools: { kind: 'native' },
    } },
  ].map(entry => JSON.stringify(entry)).join('\n')
  await page.addInitScript(() => localStorage.setItem('pi_session_viewer_locale', 'zh-CN'))
  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles({ name: 'inspector-layout.jsonl', mimeType: 'application/json', buffer: Buffer.from(lines) })
  await expect(page.locator('.event-row[data-event-id="native-first:system-context"]')).toHaveCount(0)
  await page.locator('.event-row[data-event-id="assistant-1:observed-system-prompt"]').click()
  await page.getByRole('tab', { name: '组成' }).click()
  const inspector = page.locator('.inspector')
  const panel = inspector.locator('.prompt-composition')
  await expect(panel.locator('.inspector-section')).toHaveCount(9)
  await expect(panel.locator('.inspector-section-title').first()).toContainText('基础模板')
  await expect(panel.locator('.inspector-section-title').nth(1)).toContainText('tools')
  await expect(panel.locator('.inspector-section-title').nth(2)).toContainText('rules')
  await expect(panel.locator('.inspector-section-title').nth(6)).toContainText('cwd')
  await expect(panel.locator('.inspector-section-title').nth(7)).toContainText('advertised_subagents')
  await expect(panel.locator('.inspector-section-title').nth(8)).toContainText('mcp_servers')
  await expect(panel.locator('.inspector-section-header').first()).toHaveCSS('font-size', '12px')
  await expect(panel.locator('.inspector-section-meta').first()).toHaveText('4 字符')
  await expect(panel.locator('.inspector-section').first()).not.toHaveAttribute('open', '')
  await expect(panel.locator('.inspector-section pre').first()).not.toBeVisible()
  await panel.locator('.inspector-section-header').first().click()
  await expect(panel.locator('.inspector-section').first()).toHaveAttribute('open', '')
  await expect(panel.locator('.inspector-section pre').first()).toContainText('Base')
  await expect(panel).not.toContainText('状态记录')
  await expect(panel).not.toContainText('补充观测')
  await expect(panel.locator('.state-section, .tool-definitions-view')).toHaveCount(0)
  for (const width of [1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 })
    expect(await panel.locator('.inspector-section-header').evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth + 1))).toBe(true)
  }

  await page.getByRole('tab', { name: '差异' }).click()
  await expect(page.getByRole('button', { name: '上一份有效提示词' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Vanilla \(/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.diff-row--removed').filter({hasText:'You are a coding assistant running inside pi'})).toBeVisible()
  await expect(page.getByRole('button', { name: '复制 Diff' })).toBeEnabled()

  await page.locator('.event-row[data-event-id="assistant-1:observed-tool-definitions"]').click()
  await expect(inspector.locator('[role="tab"]')).toHaveText(['概览', '内容', '原始数据'])
  await expect(inspector.locator('.tool-definitions-view .inspector-section')).toHaveCount(15)
  await expect(inspector.locator('.tool-source-badge--unknown')).toHaveCount(15)
  await expect(inspector).not.toContainText('个注册来源未记录')
  await expect(inspector.locator('.tool-definitions-view .inspector-section').first()).not.toHaveAttribute('open', '')
  await expect(inspector.locator('.tool-definitions-view pre').first()).not.toBeVisible()
  await inspector.locator('.tool-definitions-view .inspector-section-header').first().click()
  await expect(inspector.locator('.tool-definitions-view .inspector-section').first()).toHaveAttribute('open', '')
  await expect(inspector.locator('.tool-definitions-view pre').first()).toContainText('A native tool declaration')
  await page.getByRole('tab', { name: '概览' }).click()
  await expect(inspector).toContainText('15 个 API 工具')

  await page.locator('.event-row[data-event-id="assistant-2:observed-system-prompt"]').click()
  await page.getByRole('tab', { name: '差异' }).click()
  await expect(page.locator('.prompt-diff-baseline-pill')).toHaveCount(2)
  await expect(page.locator('.prompt-diff-baseline-pill.is-active')).toHaveAttribute('title', 'observation-1')
  await expect(page.locator('.prompt-diff-badges')).toContainText('+2')
  await expect(page.locator('.prompt-diff-badges')).toContainText('-2')
  await expect(page.locator('.diff-table .diff-row--removed')).toHaveCount(2)
  await expect(page.locator('.diff-table .diff-row--added')).toHaveCount(2)
  await expect(page.locator('.diff-row--removed').filter({hasText:'Rules before'})).toBeVisible()
  await expect(page.locator('.diff-row--added').filter({hasText:'Rules after'})).toBeVisible()
  await expect(page.locator('.diff-row--unchanged').filter({hasText:'Base'}).first()).toBeVisible()
  await expect(page.locator('.state-diff-list')).toHaveCount(0)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { document.documentElement.dataset.copiedDiff = text },
    } })
  })
  await page.getByRole('button', { name: '复制 Diff' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-copied-diff', /- Rules before/)
  await expect(page.locator('html')).toHaveAttribute('data-copied-diff', /\+ Rules after/)
  await page.getByRole('button', { name: /^Vanilla \(/ }).click()
  await expect(page.locator('.diff-row--added').filter({hasText:'Exact custom text'})).toBeVisible()
  await page.getByRole('button', { name: '上一份有效提示词' }).click()
  await expect(page.locator('.prompt-diff-badges')).toContainText('+2')
  await expect(page.locator('.prompt-diff-badges')).toContainText('-2')
})

test('工具定义显示首次关联请求真实观测的来源', async ({ page }) => {
  const timestamp = '2026-01-01T10:00:00.000Z'
  const tools = ['read', 'write', 'web_search'].map(name => ({name,description:name,parameters:{}}))
  const rows = [
    {type:'session',version:3,id:'source-view',timestamp,cwd:'/work/demo'},
    {type:'message',id:'s',parentId:null,timestamp,message:{role:'system',timestamp:1,content:'',toolsAdded:tools}},
    {type:'message',id:'u',parentId:'s',timestamp,message:{role:'user',content:'hello'}},
    {type:'message',id:'a',parentId:'u',timestamp,message:{role:'assistant',stopReason:'toolUse',content:[{type:'text',text:'ok'},{type:'toolCall',id:'call-write',name:'write',arguments:{}}]}},
    {type:'custom',id:'o',parentId:'a',timestamp,customType:'pi-session-viewer.observation',data:{
      schemaVersion:2,piVersion:'1.7.0',anchorEntryId:'u',assistantEntryId:'a',
      system:{kind:'unknown'},tools:{kind:'native'},
      toolSources:[
        {name:'read',sourceInfo:{path:'builtin:read',source:'builtin'}},
        {name:'write',sourceInfo:{path:'/work/node_modules/pi-cc-extensions/dist/index.js',source:'npm:pi-cc-extensions'}},
        {name:'web_search',sourceInfo:{path:'/work/node_modules/pi-web-access/dist/index.js',source:'npm:pi-web-access'}},
      ],
    }},
    {type:'message',id:'r',parentId:'o',timestamp,message:{role:'toolResult',toolCallId:'call-write',toolName:'write',content:[{type:'text',text:'ok'}],isError:false}},
  ]
  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles({name:'source-view.jsonl',mimeType:'application/json',buffer:Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n'))})
  await page.locator('.event-row.event--tool-definitions').click()
  const list = page.locator('.tool-definitions-view')
  await expect(list.locator('.tool-source-badge--builtin')).toHaveCount(1)
  await expect(list.locator('.tool-source-badge--extension')).toHaveCount(2)
  await expect(list.locator('.tool-source-badge--unknown')).toHaveCount(0)
  await expect(list).toContainText('pi-cc-extensions')
  await expect(list).toContainText('pi-web-access')
  await page.getByRole('tab',{name:'Raw'}).click()
  await expect(page.locator('.inspector pre')).toContainText('sourceInfo')
  await expect(page.locator('.inspector pre')).toContainText('pi-cc-extensions')
  const inspector = page.locator('.inspector')
  for (const kind of ['tool-definitions', 'user', 'assistant', 'tool-call', 'tool-result']) {
    await page.locator(`.event-row.event--${kind}`).first().click()
    await page.getByRole('tab', {name:'Overview'}).click()
    await expect(inspector.locator('.event-facts dt').filter({hasText:/^(System prompt|Tool definitions|Tool definition|Observed tool sources)$/})).toHaveCount(0)
    if (kind === 'tool-call' || kind === 'tool-result') {
      await expect(inspector.locator('.tool-name-fact .tool-source-badge')).toHaveText('pi-cc-extensions')
    }
  }
})

test('reports a copy error when the Clipboard API is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  })
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  const copy = page.locator('.header-path-copy')
  await copy.click()
  await expect(copy).toHaveAttribute('data-copy-status', 'error')
  await expect(page.locator('.copy-status-toast')).toHaveText('Copy failed')
})

test('Native fallback 明确标识来源，Tool Definitions 只在连续同证据 baseline 存在时显示 Diff', async ({ page }) => {
  const timestamp = '2026-01-01T10:00:00.000Z'
  const nativeTool = { name: 'read', description: 'native read', parameters: { type: 'object' } }
  const observedTool = (name: string, description: string) => ({
    name,
    description,
    parameters: { type: 'object' },
    request: { name, description, parameters: { type: 'object' } },
  })
  const lines = [
    { type: 'session', version: 3, id: 'tool-diff-source-boundary', timestamp, cwd: '/work/demo' },
    { type: 'message', id: 'system', parentId: null, timestamp, message: { role: 'system', timestamp: 1, content: 'native prompt', toolsAdded: [nativeTool] } },
    { type: 'message', id: 'user-1', parentId: 'system', timestamp, message: { role: 'user', content: 'one' } },
    { type: 'message', id: 'assistant-1', parentId: 'user-1', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'one' }] } },
    { type: 'custom', id: 'observation-1', parentId: 'assistant-1', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-1', assistantEntryId: 'assistant-1',
      system: { kind: 'unknown' },
      tools: { kind: 'value', value: [observedTool('read', 'observed read'), observedTool('bash', 'observed bash')] },
    } },
    { type: 'message', id: 'user-2', parentId: 'observation-1', timestamp, message: { role: 'user', content: 'two' } },
    { type: 'message', id: 'assistant-2', parentId: 'user-2', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } },
    { type: 'custom', id: 'observation-2', parentId: 'assistant-2', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-2', assistantEntryId: 'assistant-2',
      system: { kind: 'unknown' }, tools: { kind: 'unknown' },
    } },
    { type: 'message', id: 'user-3', parentId: 'observation-2', timestamp, message: { role: 'user', content: 'three' } },
    { type: 'message', id: 'assistant-3', parentId: 'user-3', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'three' }] } },
    { type: 'custom', id: 'observation-3', parentId: 'assistant-3', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-3', assistantEntryId: 'assistant-3',
      system: { kind: 'unknown' },
      tools: { kind: 'value', value: [observedTool('read', 'observed read'), observedTool('bash', 'observed bash')] },
    } },
    { type: 'message', id: 'user-4', parentId: 'observation-3', timestamp, message: { role: 'user', content: 'four' } },
    { type: 'message', id: 'assistant-4', parentId: 'user-4', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'four' }] } },
    { type: 'custom', id: 'observation-4', parentId: 'assistant-4', timestamp, customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'user-4', assistantEntryId: 'assistant-4',
      system: { kind: 'unknown' },
      tools: { kind: 'value', value: [observedTool('read', 'observed read changed'), observedTool('web', 'observed web')] },
    } },
  ].map(entry => JSON.stringify(entry)).join('\n')

  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'tool-diff-source-boundary.jsonl', mimeType: 'application/json', buffer: Buffer.from(lines),
  })
  const inspectorTabs = page.locator('.inspector [role="tab"]')

  await page.locator('.event-row[data-event-id="assistant-1:observed-tool-definitions"]').click()
  await expect(inspectorTabs).toHaveText(['Overview', 'Content', 'Raw'])

  await page.locator('.event-row[data-event-id="assistant-2:native-tool-definitions"]').click()
  await expect(page.locator('.inspector-heading p')).toHaveText('Pi Native Tool Definitions')
  await expect(page.locator('.native-fallback-notice')).toContainText('may differ from what was sent to the Provider')
  await expect(inspectorTabs).toHaveText(['Overview', 'Content', 'Raw'])
  await page.getByRole('tab', { name: 'Raw' }).click()
  await expect(page.locator('.inspector pre')).toContainText('"id": "system"')

  await page.locator('.event-row[data-event-id="assistant-3:observed-tool-definitions"]').click()
  await expect(inspectorTabs).toHaveText(['Overview', 'Content', 'Raw'])

  await page.locator('.timeline-scroll').evaluate(element => { element.scrollTop = element.scrollHeight })
  await page.locator('.event-row[data-event-id="assistant-4:observed-tool-definitions"]').click()
  await expect(inspectorTabs).toHaveText(['Overview', 'Content', 'Diff', 'Raw'])
  await page.getByRole('tab', { name: 'Diff' }).click()
  await expect(page.locator('.tool-diff-view .prompt-diff-badges')).toContainText('+1')
  await expect(page.locator('.tool-diff-view .prompt-diff-badges')).toContainText('-1')
  await expect(page.locator('.tool-diff-view .prompt-diff-badges')).toContainText('~1')
  const changes = page.locator('.tool-definition-diff-list .inspector-section')
  await expect(changes).toHaveCount(3)
  await expect(changes).toContainText(['readChanged', 'webAdded', 'bashRemoved'])
})
