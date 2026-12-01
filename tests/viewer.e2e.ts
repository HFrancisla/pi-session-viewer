import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { decodeSessionToken, encodeSessionToken } from '../src/core/session-token'
import { subagentTargetCandidates } from '../src/core/subagent-detector'
import assert from 'node:assert/strict'
import { expect, test } from './helpers/playwright'

test('requires an instance token before requesting session data', async ({ page }) => {
  const apiRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/')) apiRequests.push(request.url())
  })

  await page.goto('/')

  await expect(page.getByRole('alert')).toContainText('Missing panel access token')
  expect(apiRequests).toEqual([])
})

test('keeps the path-copy button in place while sessions load', async ({ page }) => {
  let resumeSessions: (() => void) | undefined
  const sessionsGate = new Promise<void>((resolve) => { resumeSessions = resolve })
  await page.route('**/api/sessions', async (route) => {
    await sessionsGate
    await route.continue()
  })

  await page.goto('/#token=dev-token')
  const copyButton = page.getByRole('button', { name: 'Copy session path' })
  await expect(copyButton).toBeVisible()
  await expect(copyButton).toBeDisabled()

  assert.ok(resumeSessions, 'expected the sessions gate resolver to be initialized')
  resumeSessions()
  await expect(copyButton).toBeEnabled()
})

test('copies the full JSONL path from the session header', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => sessionStorage.setItem('copied-text', text) },
    })
  })

  await page.goto('/#token=dev-token')
  const header = page.locator('.header-session:not(.header-session--breadcrumbs)')
  const copyButton = page.getByRole('button', { name: 'Copy session path' })
  await expect(copyButton).toBeEnabled()
  const fullPath = (await copyButton.getAttribute('title'))?.split('\n').at(-1)
  expect(fullPath).toMatch(/\.jsonl$/)
  expect(await header.getAttribute('title')).toBeNull()
  expect(await header.locator('.header-session-info span').getAttribute('title')).toBeNull()
  await expect(page.locator('.session-item.is-selected')).toHaveAttribute('title', '/work/demo')

  const buttonWidth = await copyButton.evaluate((element) => element.getBoundingClientRect().width)
  await copyButton.hover()
  await page.mouse.down()
  await expect.poll(() => copyButton.evaluate((element) => getComputedStyle(element).boxShadow)).toContain('inset')
  await page.mouse.up()
  await copyButton.click()

  expect(await page.evaluate(() => sessionStorage.getItem('copied-text'))).toBe(fullPath)
  await expect(copyButton).toHaveAttribute('aria-label', 'Copy session path')
  await expect(copyButton).toHaveAttribute('data-copy-status', 'success')
  await expect(copyButton).toHaveCSS('width', `${buttonWidth}px`)
})

test('opens a single subagent directly without showing a chooser', async ({ page }) => {
  const cwd = '/work/demo'
  const parentPath = 'demo/single-parent.jsonl'
  const childPath = 'demo/subagent-artifacts/single-child.jsonl'
  const parentToken = encodeSessionToken(parentPath)
  const modifiedAt = '2026-01-01T10:00:00.000Z'
  const content = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join('\n')
  const parentContent = content([
    { type: 'session', version: 3, id: 'single-parent', timestamp: modifiedAt, cwd },
    {
      type: 'message', id: 'single-user', parentId: null, timestamp: modifiedAt,
      message: { role: 'user', timestamp: Date.parse(modifiedAt), content: 'Open one child session' },
    },
    {
      type: 'message', id: 'single-assistant', parentId: 'single-user', timestamp: modifiedAt,
      message: {
        role: 'assistant', timestamp: Date.parse(modifiedAt),
        content: [{ type: 'toolCall', id: 'single-call', name: 'subagent', arguments: { agent: 'single-worker' } }],
      },
    },
    {
      type: 'message', id: 'single-result', parentId: 'single-assistant', timestamp: modifiedAt,
      message: {
        role: 'toolResult', timestamp: Date.parse(modifiedAt), toolCallId: 'single-call', toolName: 'subagent',
        content: [{ type: 'text', text: 'Child session created' }],
        details: { results: [{ targetFile: childPath, agent: 'single-worker', task: 'Complete the task' }] },
      },
    },
  ])
  const childContent = content([
    { type: 'session', version: 3, id: 'single-child', timestamp: modifiedAt, cwd },
    {
      type: 'message', id: 'child-system', parentId: null, timestamp: modifiedAt,
      message: {
        role: 'system', timestamp: Date.parse(modifiedAt), content: 'NATIVE_CHILD_SYSTEM',
        toolsAdded: [{
          name: 'read', description: 'native read',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        }],
      },
    },
    {
      type: 'message', id: 'child-user', parentId: 'child-system', timestamp: modifiedAt,
      message: { role: 'user', timestamp: Date.parse(modifiedAt), content: 'Single child session content' },
    },
    {
      type: 'message', id: 'child-assistant', parentId: 'child-user', timestamp: modifiedAt,
      message: {
        role: 'assistant', timestamp: Date.parse(modifiedAt), stopReason: 'stop',
        content: [{ type: 'text', text: 'Child complete' }],
      },
    },
    {
      type: 'custom', customType: 'pi-session-viewer.observation', id: 'child-observation',
      parentId: 'child-assistant', timestamp: modifiedAt,
      data: {
        schemaVersion: 2,
        anchorEntryId: 'child-user',
        assistantEntryId: 'child-assistant',
        system: { kind: 'value', value: [{ role: 'system', text: 'CHILD_PROVIDER_SYSTEM_OVERRIDE' }] },
        tools: {
          kind: 'value',
          value: [{
            name: 'read', description: 'observed read',
            parameters: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                provider_marker: { type: 'string' },
              },
            },
            request: {
              type: 'function',
              function: {
                name: 'read',
                description: 'observed read',
                parameters: {
                  type: 'object',
                  properties: {
                    path: { type: 'string' },
                    provider_marker: { type: 'string' },
                  },
                },
              },
            },
          }],
        },
      },
    },
  ])

  await page.route('**/api/sessions', async (route) => {
    await route.fulfill({
      json: {
        root: '/synthetic/sessions',
        currentCwd: cwd,
        projects: [{ cwd, name: 'demo', count: 1, latestModifiedAt: modifiedAt }],
        sessions: [{
          token: parentToken, id: 'single-parent', title: 'Single subagent parent', cwd,
          timestamp: modifiedAt, modifiedAt, fileVersion: parentToken, relativePath: parentPath,
        }],
        warnings: [],
      },
    })
  })
  await page.route('**/api/sessions/*', async (route) => {
    const token = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '')
    const relativePath = decodeSessionToken(token)
    if (relativePath === parentPath) {
      await route.fulfill({ json: { token, relativePath, modifiedAt, fileVersion: token, content: parentContent } })
    } else if (relativePath === childPath) {
      await route.fulfill({ json: { token, relativePath, modifiedAt, fileVersion: token, content: childContent } })
    } else {
      await route.fulfill({ status: 404, json: { error: 'not found' } })
    }
  })
  await page.route('**/api/resolve**', async (route) => {
    const target = new URL(route.request().url()).searchParams.get('target')
    if (target !== childPath) {
      await route.fulfill({ status: 404, json: { error: 'not found' } })
      return
    }
    await route.fulfill({
      json: { token: encodeSessionToken(childPath), relativePath: childPath, modifiedAt, fileVersion: encodeSessionToken(childPath), content: childContent },
    })
  })

  await page.goto('/#token=dev-token&cwd=/work/demo')
  await expect(page.locator('.header-session strong')).toHaveText('Open one child session')
  const invocationRow = page.locator('.event-row[data-event-id="single-assistant:tool:0"]')
  const resultRow = page.locator('.event-row[data-event-id="single-result:result"]')
  const opener = invocationRow.locator('.event-subagent-tag')
  await expect(opener).toHaveCount(1)
  await expect(resultRow.locator('.event-subagent-tag')).toHaveCount(0)
  await expect(opener).not.toHaveAttribute('aria-expanded')
  await opener.click()
  await expect(page.locator('.event-subagent-options')).toHaveCount(0)
  await expect(page.locator('.header-session strong')).toHaveText('Single child session content')
  await expect(page.locator('.event-row').filter({ hasText: 'System Prompt' }))
    .toContainText('CHILD_PROVIDER_SYSTEM_OVERRIDE')
  const toolDefinitions = page.locator('.event-row').filter({ hasText: 'Tool Definitions' })
  await expect(toolDefinitions).toContainText('Mounted 1 API tools')
  await toolDefinitions.click()
  await page.getByRole('tab', { name: 'Raw' }).click()
  await expect(page.locator('#inspector-tabpanel')).toContainText('provider_marker')
  await expect(page.locator('#inspector-tabpanel')).not.toContainText('NATIVE_CHILD_SYSTEM')
})

test('opens an async subagent when the server root is already the project session directory', async ({ page }) => {
  const sessionRoot = path.resolve('tests/fixtures/sessions')
  const parentRelative = 'demo/project-root-parent.jsonl'
  const parentFile = path.join(sessionRoot, parentRelative)
  const parentStem = 'demo/project-root-parent'
  const runId = '11111111-2222-4333-8444-555555555555'
  const childRelative = `${parentStem}/${runId}/run-0/session.jsonl`
  const childFile = path.join(sessionRoot, childRelative)
  const fakeAbsoluteChild = `/fake/.pi/agent/sessions/sessions/${childRelative}`
  const modifiedAt = '2026-01-02T10:00:00.000Z'
  const content = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join('\n')
  const parentContent = content([
    { type: 'session', version: 3, id: 'project-root-parent', timestamp: modifiedAt, cwd: '/work/demo' },
    {
      type: 'message', id: 'root-user', parentId: null, timestamp: modifiedAt,
      message: { role: 'user', timestamp: Date.parse(modifiedAt), content: 'Project-root navigation' },
    },
    {
      type: 'message', id: 'root-assistant', parentId: 'root-user', timestamp: modifiedAt,
      message: {
        role: 'assistant', timestamp: Date.parse(modifiedAt),
        content: [{ type: 'toolCall', id: 'root-call', name: 'subagent', arguments: { agent: 'delegate', task: 'Send a greeting' } }],
      },
    },
    {
      type: 'message', id: 'root-result', parentId: 'root-assistant', timestamp: modifiedAt,
      message: {
        role: 'toolResult', timestamp: Date.parse(modifiedAt), toolCallId: 'root-call', toolName: 'subagent',
        content: [{ type: 'text', text: 'Async delegate launched' }],
        details: { mode: 'single', runId, toolCallId: 'root-call', results: [] },
      },
    },
    {
      type: 'custom_message', customType: 'subagent-notify', id: 'root-notify', parentId: 'root-result',
      timestamp: modifiedAt, content: 'Background task completed: delegate', display: false,
      details: { runs: [{ agent: 'delegate', status: 'completed', runId, sessionLabel: 'Session file', sessionValue: fakeAbsoluteChild }] },
    },
    {
      type: 'message', id: 'root-finished', parentId: 'root-notify', timestamp: modifiedAt,
      message: { role: 'assistant', timestamp: Date.parse(modifiedAt), content: [{ type: 'text', text: 'Delegate finished' }] },
    },
  ])
  const childContent = content([
    { type: 'session', version: 3, id: 'project-root-child', timestamp: modifiedAt, cwd: '/work/demo', parentSession: 'project-root-parent' },
    {
      type: 'message', id: 'child-user', parentId: null, timestamp: modifiedAt,
      message: { role: 'user', timestamp: Date.parse(modifiedAt), content: 'Project-root child' },
    },
  ])

  await mkdir(path.dirname(parentFile), { recursive: true })
  await mkdir(path.dirname(childFile), { recursive: true })
  await writeFile(parentFile, parentContent)
  await writeFile(childFile, childContent)
  try {
    const resolveStatuses: number[] = []
    page.on('response', (response) => {
      if (response.url().includes('/api/resolve')) resolveStatuses.push(response.status())
    })
    await page.goto('/#token=dev-token')
    await page.locator('.session-item').filter({ hasText: 'Project-root navigation' }).click()
    await expect(page.locator('.header-session strong')).toHaveText('Project-root navigation')

    await page.getByRole('button', { name: 'View subagent process: delegate' }).click()

    await expect(page.locator('.header-session strong')).toHaveText('Project-root child')
    expect(resolveStatuses).toEqual([200])
    await expect(page.getByRole('alert')).toHaveCount(0)
  } finally {
    await rm(parentFile, { force: true })
    await rm(path.join(sessionRoot, parentStem), { recursive: true, force: true })
  }
})

test('opens workflow children from the invoking subagent call', async ({ page }) => {
  const cwd = '/work/demo'
  const parentPath = 'demo/workflow-parent.jsonl'
  const workflowRunId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const children = [
    { runId: '11111111-1111-4111-8111-111111111111', agent: 'scout', workflowKey: 'inspect-readme' },
    { runId: '22222222-2222-4222-8222-222222222222', agent: 'delegate', workflowKey: 'inspect-package' },
  ]
  const childPaths = children.map((child) => `${parentPath.replace(/\.jsonl$/, '')}/${child.runId}/run-0/session.jsonl`)
  const parentToken = encodeSessionToken(parentPath)
  const modifiedAt = '2026-01-01T10:00:00.000Z'
  const content = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join('\n')
  const parentContent = content([
    { type: 'session', version: 3, id: 'workflow-parent', timestamp: modifiedAt, cwd },
    {
      type: 'message', id: 'workflow-user', parentId: null, timestamp: modifiedAt,
      message: { role: 'user', timestamp: Date.parse(modifiedAt), content: 'Run two workers' },
    },
    {
      type: 'message', id: 'workflow-assistant', parentId: 'workflow-user', timestamp: modifiedAt,
      message: {
        role: 'assistant', timestamp: Date.parse(modifiedAt),
        content: [{ type: 'toolCall', id: 'workflow-call', name: 'subagent', arguments: { workflow: true } }],
      },
    },
    {
      type: 'message', id: 'workflow-result', parentId: 'workflow-assistant', timestamp: modifiedAt,
      message: {
        role: 'toolResult', timestamp: Date.parse(modifiedAt), toolCallId: 'workflow-call', toolName: 'subagent',
        content: [{ type: 'text', text: 'Workflow completed' }],
        details: { mode: 'workflow', runId: workflowRunId, toolCallId: 'workflow-call', results: [], workflowChildren: { children: [] } },
      },
    },
    {
      type: 'custom_message', customType: 'subagent-notify', id: 'workflow-notice', parentId: 'workflow-result',
      timestamp: modifiedAt, content: 'Workflow completed',
      details: {
        runs: [{
          agent: 'workflow', status: 'completed', runId: workflowRunId, workflowRunId,
          childRuns: children.map((child) => ({ ...child, status: 'completed' })),
          childOutputs: children.map((child) => ({
            ...child,
            status: 'completed',
            outputArtifactPath: `/synthetic/sessions/demo/subagent-artifacts/${child.runId}_${child.agent}_output.md`,
          })),
        }],
      },
    },
    {
      type: 'message', id: 'workflow-finished', parentId: 'workflow-notice', timestamp: modifiedAt,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Workers finished' }] },
    },
  ])
  const childContents = children.map((child, index) => {
    const childPath = childPaths[index]
    if (!childPath) throw new Error(`Expected a child path for workflow child ${child.runId}`)
    return [childPath, content([
      { type: 'session', version: 3, id: child.runId, timestamp: modifiedAt, cwd, parentSession: 'workflow-parent' },
      {
        type: 'message', id: `${child.runId}-user`, parentId: null, timestamp: modifiedAt,
        message: { role: 'user', timestamp: Date.parse(modifiedAt), content: `Workflow child session: ${child.agent}` },
      },
    ])] as const
  })
  const sessionContents = new Map<string, string>([[parentPath, parentContent], ...childContents])
  const requestedPaths: string[] = []

  await page.route('**/api/sessions', async (route) => {
    await route.fulfill({
      json: {
        root: '/synthetic/sessions', currentCwd: cwd,
        projects: [{ cwd, name: 'demo', count: 1, latestModifiedAt: modifiedAt }],
        sessions: [{ token: parentToken, id: 'workflow-parent', title: 'Workflow parent', cwd, timestamp: modifiedAt, modifiedAt, fileVersion: parentToken, relativePath: parentPath }],
        warnings: [],
      },
    })
  })
  await page.route('**/api/sessions/*', async (route) => {
    const token = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '')
    const relativePath = decodeSessionToken(token)
    const sessionContent = sessionContents.get(relativePath)
    if (!sessionContent) {
      await route.fulfill({ status: 404, json: { error: 'Synthetic session not found' } })
      return
    }
    requestedPaths.push(relativePath)
    await route.fulfill({ json: { token, relativePath, modifiedAt, fileVersion: token, content: sessionContent } })
  })
  await page.route('**/api/resolve**', async (route) => {
    const searchParams = new URL(route.request().url()).searchParams
    const target = searchParams.get('target') ?? ''
    const parent = searchParams.get('parent') ?? undefined
    const relativePath = subagentTargetCandidates(target, parent).find((candidate) => sessionContents.has(candidate))
    const sessionContent = relativePath ? sessionContents.get(relativePath) : undefined
    if (!relativePath || !sessionContent) {
      await route.fulfill({ status: 404, json: { error: 'Synthetic session not found' } })
      return
    }
    requestedPaths.push(relativePath)
    await route.fulfill({
      json: { token: encodeSessionToken(relativePath), relativePath, modifiedAt, fileVersion: encodeSessionToken(relativePath), content: sessionContent },
    })
  })

  await page.goto('/#token=dev-token&cwd=/work/demo')
  const invocationRow = page.locator('.event-row[data-event-id="workflow-assistant:tool:0"]')
  const resultRow = page.locator('.event-row[data-event-id="workflow-result:result"]')
  const opener = invocationRow.locator('.event-subagent-tag')
  await expect(opener).toHaveCount(1)
  await expect(opener).toContainText('2 Subagent')
  await expect(resultRow.locator('.event-subagent-tag')).toHaveCount(0)
  await opener.click()

  const choices = page.locator('.event-subagent-options')
  await expect(choices.getByRole('button', { name: 'View subagent process: scout' })).toBeVisible()
  await expect(choices.getByRole('button', { name: 'View subagent process: delegate' })).toBeVisible()
  await choices.getByRole('button', { name: 'View subagent process: scout' }).click()

  await expect(page.locator('.header-session--breadcrumbs')).toContainText('Workflow child session: scout')
  expect(requestedPaths).toContain(childPaths[0])
})

test('browses a Pi session end to end on desktop', async ({ page }) => {
  // Keep the URL with each console error so a deliberately provoked 404 can be
  // told apart from an unexpected one.
  const browserErrors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(`${message.text()} @ ${message.location().url}`)
  })
  page.on('pageerror', (error) => browserErrors.push(`${error.message} @ `))

  await page.goto('/#token=dev-token')
  await page.setViewportSize({ width: 1280, height: 1200 })
  await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/$/)
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/favicon.svg')
  const faviconResponse = await page.request.get('/favicon.svg')
  expect(faviconResponse.status()).toBe(200)
  expect(faviconResponse.headers()['content-type']).toContain('image/svg+xml')
  await expect(page.getByText('工具配对演示', { exact: true }).first()).toBeVisible()
  // Pi's `system` bookkeeping entries (model switch, session info, context edit,
  // usage) are filtered out when the viewer opens.
  const systemFilter = page.getByLabel('System', { exact: true })
  await expect(systemFilter).not.toBeChecked()
  // The final Assistant has no request observation, so its two request-state
  // slots are retained as explicitly labeled Pi Native fallbacks.
  await expect(page.locator('.event-row')).toHaveCount(12)
  await expect(page.locator('.event-row[data-event-id="current:native-system-prompt"]')).toContainText('Pi Native Prompt')
  await expect(page.locator('.event-row[data-event-id="current:native-tool-definitions"]')).toContainText('Pi Native Tool Definitions')
  const llmOutputStarts = page.locator('.event-row.llm-output-group-start')
  await expect(llmOutputStarts).toHaveCount(2)
  const firstGroupId = await llmOutputStarts.first().getAttribute('data-llm-output-group')
  const secondGroupId = await llmOutputStarts.nth(1).getAttribute('data-llm-output-group')
  const firstLlmOutput = page.locator(`.event-row[data-llm-output-group="${firstGroupId}"]`)
  const secondLlmOutput = page.locator(`.event-row[data-llm-output-group="${secondGroupId}"]`)
  await expect(firstLlmOutput).toHaveCount(4)
  await expect(firstLlmOutput.locator('.event--tool-result')).toHaveCount(0)
  await expect(secondLlmOutput).toHaveCount(1)
  await expect(page.locator('.filter-kind-icon')).toHaveCount(8)
  await expect(page.locator('.filter-swatch')).toHaveCount(0)
  // Event identity must remain visually consistent across filter, title,
  // node, selection and inspector. Do not collapse these semantic colours.
  const visualRoles = await page.locator('.event-row').evaluateAll(rows => {
    const colorOf = (row: Element, selector: string): string => {
      const element = row.querySelector(selector)
      if (!element) throw new Error(`Expected ${selector} in every timeline row.`)
      return getComputedStyle(element).color
    }
    const titles = rows.map(row => colorOf(row, '.event-title-line strong'))
    const nodes = rows.map(row => colorOf(row, '.track-dot'))
    return { titleColors: new Set(titles).size, mismatches: titles.filter((color, index) => color !== nodes[index]).length }
  })
  expect(visualRoles.titleColors).toBeGreaterThan(1)
  expect(visualRoles.mismatches).toBe(0)
  await expect(page.locator('.warning-strip')).toContainText('1 parse warning')
  await expect(page.locator('#branch-select option')).toHaveCount(2)
  await page.locator('#branch-select').selectOption({ label: '旧尝试' })
  await expect(page.getByText('旧分支回复', { exact: true })).toBeVisible()
  await page.locator('#branch-select').selectOption({ label: 'Current branch' })
  await expect(page.getByText('当前分支回复', { exact: true })).toBeVisible()
  // The demo session contains a failed assistant attempt that a context_edit
  // removed from the model's context. The raw record stays visible, marked.
  // The omitted entry expands into four rows (thinking, text and two tool calls);
  // every one of them is marked, and no other row is.
  const markedRows = page.locator('.event-row').filter({ has: page.locator('.event-context-mark') })
  await expect(markedRows).toHaveCount(4)
  await expect(page.locator('.event-context-mark').first()).toContainText('Context edit removed')
  await expect(markedRows.filter({ hasText: 'Thinking' })).toHaveCount(1)
  await expect(markedRows.filter({ hasText: '当前分支回复' })).toHaveCount(0)
  // Turn header and branch bar report the native persisted context projection.
  await expect(page.locator('.turn-context-note')).toHaveCount(1)
  await expect(page.locator('.branch-bar .context-summary')).toContainText('5 messages, 1 excluded')

  // Switching to the branch that still reaches that entry drops the marks.
  await page.locator('#branch-select').selectOption({ label: '旧尝试' })
  await expect(page.locator('.event-context-mark')).toHaveCount(0)
  await page.locator('#branch-select').selectOption({ label: 'Current branch' })
  await expect(page.locator('.event-context-mark')).toHaveCount(4)


  // Entry types Pi documents beyond messages: a context edit and a usage entry.
  // Both are `system` events, so the filter has to bring them back first.
  await systemFilter.check()
  await expect(page.locator('.event-row')).toHaveCount(16)
  await expect(page.locator('.event-row[data-event-id="current:native-system-prompt"]')).toHaveCount(1)
  await expect(page.locator('.event-row[data-event-id="current:native-tool-definitions"]')).toHaveCount(1)
  const contextEditRow = page.locator('.event-row').filter({
    has: page.locator('.event-title-line strong').filter({ hasText: /^Context Edit$/ }),
  })
  await expect(contextEditRow).toHaveCount(1)
  await contextEditRow.click()
  await expect(page.locator('.content-view pre')).toContainText('Target: assistant')
  await expect(page.locator('.content-view pre')).toContainText('omitted from model context')
  // The row labels its target by preview. The jump itself lives in the inspector,
  // because the row is a button and must not contain another control.
  await expect(contextEditRow.locator('.event-context-target')).toContainText('targets:')
  await expect(contextEditRow.locator('[role="button"], button')).toHaveCount(0)
  await page.locator('.inspector .inspector-action-btn', { hasText: 'Jump to target' }).click()
  await expect(page.locator('.event-row.is-selected .event-summary')).toContainText('我先检查测试结果')

  // Selecting an excluded row offers the jump back to the edit that removed it.
  const markedRow = page.locator('.event-row').filter({ has: page.locator('.event-context-mark') }).first()
  await markedRow.click()
  await page.locator('.inspector .inspector-action-btn', { hasText: 'Jump to the context edit' }).click()
  await expect(page.locator('.event-row.is-selected')).toContainText('Context Edit')

  const usageRow = page.locator('.event-row').filter({ hasText: 'Usage: cache_warm' })
  await expect(usageRow).toHaveCount(1)
  await usageRow.click()
  await expect(page.locator('.content-view pre')).toContainText('cacheRead=50000')

  const firstTurnEvents = page.locator('.event-row[data-turn-id="turn-1"]')
  await expect(firstTurnEvents.first()).toHaveClass(/event--user/)
  const setupEvents = page.locator('.event-row[data-turn-id="turn-setup"]')
  const promptRow = setupEvents.and(page.locator('.event--system-prompt'))
  await expect(promptRow).toHaveCount(1)
  await promptRow.click()
  await page.getByRole('tab', { name: 'Composition' }).click()
  const inspector = page.locator('.inspector')
  await expect(inspector.locator('.prompt-composition')).toContainText('project_context')
  await expect(inspector.locator('.tool-definitions-view')).toHaveCount(0)
  const definitionsRow = setupEvents.and(page.locator('.event--tool-definitions'))
  await expect(definitionsRow).toHaveCount(1)
  await definitionsRow.click()
  await expect(inspector.locator('[role="tab"]')).toHaveText(['Overview', 'Content', 'Raw'])
  await expect(inspector.locator('.tool-definitions-view .inspector-section')).toHaveCount(2)
  await expect(inspector.locator('.tool-definitions-view pre').first()).toContainText('"command"')
  await expect(inspector.locator('.tool-source-badge--unknown')).toHaveCount(2)

  const testCall = page.locator('.event--tool-call').filter({ hasText: 'npm test' })
  await testCall.click()

  const rowsAlignment = await page.evaluate(() => {
    const summary = document.querySelector('.session-summary')?.getBoundingClientRect()
    const heading = document.querySelector('.inspector-heading')?.getBoundingClientRect()
    const filterBar = document.querySelector('.filter-bar')?.getBoundingClientRect()
    const inspectorTabs = document.querySelector('.inspector .tab-list')?.getBoundingClientRect()
    const branchBar = document.querySelector('.branch-bar')?.getBoundingClientRect()
    const contentToolbar = document.querySelector('.content-header-toolbar')?.getBoundingClientRect()
    return {
      row1: {
        summaryHeight: summary?.height,
        headingHeight: heading?.height,
      },
      row2: {
        filterTop: filterBar?.top,
        tabsTop: inspectorTabs?.top,
        filterHeight: filterBar?.height,
        tabsHeight: inspectorTabs?.height,
      },
      row3: {
        branchTop: branchBar?.top,
        toolbarTop: contentToolbar?.top,
        branchHeight: branchBar?.height,
        toolbarHeight: contentToolbar?.height,
      },
    }
  })
  expect(Math.abs((rowsAlignment.row1.headingHeight ?? 0) - (rowsAlignment.row1.summaryHeight ?? 0))).toBeLessThanOrEqual(1)
  expect(Math.abs((rowsAlignment.row2.tabsTop ?? 0) - (rowsAlignment.row2.filterTop ?? 0))).toBeLessThanOrEqual(1)
  expect(rowsAlignment.row2.filterHeight).toBeGreaterThanOrEqual(36)
  expect(rowsAlignment.row2.tabsHeight).toBeGreaterThanOrEqual(36)
  expect(Math.abs((rowsAlignment.row3.toolbarHeight ?? 0) - (rowsAlignment.row3.branchHeight ?? 0))).toBeLessThanOrEqual(1)

  // Adding the context note must not push the pre-existing right-aligned counters
  // toward the middle of their bars.
  const barAlignment = await page.evaluate(() => {
    const near = (el: Element, container: Element, tolerance: number) => {
      const box = el.getBoundingClientRect()
      const parent = container.getBoundingClientRect()
      return parent.right - box.right <= tolerance
    }
    const header = document.querySelector('.turn-group > header:has(.turn-context-note)')
    const bar = document.querySelector('.branch-bar')
    const summary = bar?.querySelector('.context-summary')
    const count = bar ? [...bar.children].find((el) =>
      !el.classList.contains('context-summary') && el.tagName === 'SPAN') : undefined
    const headerCount = header?.children.item(1)
    const headerNote = header?.lastElementChild
    if (!header || !bar || !summary || !count || !headerCount || !headerNote) {
      throw new Error('Expected the branch summary and context-exclusion header fixture elements')
    }
    return {
      headerNoteRightAligned: near(headerNote, header, 20),
      headerCountBeforeNote: headerCount.getBoundingClientRect().right <= headerNote.getBoundingClientRect().left,
      summaryRightAligned: near(summary, bar, 20),
      countBeforeSummary: count.getBoundingClientRect().right <= summary.getBoundingClientRect().left,
    }
  })
  expect(barAlignment.headerNoteRightAligned).toBe(true)
  expect(barAlignment.headerCountBeforeNote).toBe(true)
  expect(barAlignment.summaryRightAligned).toBe(true)
  expect(barAlignment.countBeforeSummary).toBe(true)

  // Labels explain themselves on hover; they are not controls.
  await expect(page.locator('.event-context-mark').first()).toHaveCSS('cursor', 'help')

  // Timeline rows are grid rows in the virtualized view, with concise accessible
  // names. A batch subagent result starts with one aggregate action in its row.
  const rowA11y = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.event-row')] as HTMLElement[]
    return {
      allRoleRow: rows.every((row) => row.getAttribute('role') === 'row'),
      allHaveCells: rows.every((row) => row.querySelectorAll('[role=gridcell]').length === 2),
      anyNativeButtonRow: rows.some((row) => row.tagName === 'BUTTON'),
      nestedActionButtons: rows.reduce((total, row) => total + row.querySelectorAll('button').length, 0),
      longestName: Math.max(...rows.map((row) => (row.getAttribute('aria-label') ?? '').length)),
      namesWithTitle: rows.every((row) => {
        const label = row.getAttribute('aria-label') ?? ''
        const title = row.querySelector('.event-title-line strong')?.textContent ?? ''
        return title.length === 0 || label.includes(title)
      }),
    }
  })
  expect(rowA11y.allRoleRow).toBe(true)
  expect(rowA11y.allHaveCells).toBe(true)
  expect(rowA11y.anyNativeButtonRow).toBe(false)
  expect(rowA11y.nestedActionButtons).toBe(1)
  expect(rowA11y.longestName).toBeLessThan(100)
  expect(rowA11y.namesWithTitle).toBe(true)

  // Keyboard: focus the virtual grid, move its active row, then select it.
  await page.locator('#branch-select').focus()
  const timeline = page.locator('.timeline-scroll')
  await timeline.focus()
  await expect(timeline).toHaveAttribute('aria-activedescendant', /^event-row-/)
  const initialActiveRow = await timeline.getAttribute('aria-activedescendant')
  await page.keyboard.press('ArrowDown')
  await expect.poll(() => timeline.getAttribute('aria-activedescendant')).not.toBe(initialActiveRow)
  await expect(page.locator('.event-row.is-focused')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(page.locator('.event-row.is-selected')).toHaveCount(1)
  // Restore the selection the following assertions depend on.
  await testCall.click()
  await expect(page.locator('.event-context-target').first()).toHaveCSS('cursor', 'help')

  await expect(page.locator('.content-view .content-header-tokens')).toContainText('chars')
  await expect(page.locator('.content-view .content-header-tokens')).not.toContainText('tokens')
  await expect(page.locator('.content-view').getByRole('button', { name: 'Copy' })).toHaveAttribute('title', 'Copy')

  await page.getByRole('tab', { name: 'Raw' }).click()
  await expect(page.locator('.raw-view .content-body-wrap.event--tool-call')).toBeVisible()
  await expect(page.locator('.content-view pre')).toContainText('"name": "bash"')
  await expect(page.locator('.raw-view .content-header-tokens')).toContainText('ID:')
  await expect(page.locator('.raw-view').getByRole('button', { name: 'Copy' })).toHaveAttribute('title', 'Copy')
  await expect(page.locator('.event--tool-result').first()).toContainText('Success')

  const laneGeometry = await page.evaluate(() => {
    const laneX = (callId: string, phase: 'start' | 'end') => {
      const rail = document.querySelector<HTMLElement>(`.causal-rail--${phase}[data-call-id="${callId}"]`)
      if (!rail) throw new Error(`Missing ${phase} rail for ${callId}`)
      return rail.getBoundingClientRect().left
    }
    return {
      first: { start: laneX('call-1', 'start'), end: laneX('call-1', 'end') },
      second: { start: laneX('call-2', 'start'), end: laneX('call-2', 'end') },
    }
  })
  expect(Math.abs(laneGeometry.first.start - laneGeometry.first.end)).toBeLessThanOrEqual(1)
  expect(Math.abs(laneGeometry.second.start - laneGeometry.second.end)).toBeLessThanOrEqual(1)
  expect(Math.abs(laneGeometry.first.start - laneGeometry.second.start)).toBeGreaterThanOrEqual(6)

  const thinkingFilter = page.getByLabel('Thinking', { exact: true })
  await thinkingFilter.uncheck()
  await expect(page.locator('.event--thinking')).toHaveCount(0)
  await thinkingFilter.check()
  await expect(page.locator('.event--thinking')).toHaveCount(1)

  const toggleAllButton = page.locator('.filter-select-all')
  await expect(toggleAllButton).toHaveText('Clear')

  await toggleAllButton.click()
  await expect(toggleAllButton).toHaveText('Select all')
  const selectWidth = await toggleAllButton.evaluate((el) => el.getBoundingClientRect().width)
  expect(selectWidth).toBeGreaterThan(0)

  await expect(thinkingFilter).not.toBeChecked()
  await expect(page.locator('.event--thinking')).toHaveCount(0)
  await expect(page.getByText('Select at least one event type.')).toBeVisible()

  await toggleAllButton.click()
  await expect(toggleAllButton).toHaveText('Clear')
  await expect(thinkingFilter).toBeChecked()
  await expect(page.locator('.event--thinking')).toHaveCount(1)

  const userFilter = page.getByLabel('User', { exact: true })
  await userFilter.uncheck()
  await expect(toggleAllButton).toHaveText('Select all')
  await toggleAllButton.click()
  await expect(toggleAllButton).toHaveText('Clear')
  await expect(userFilter).toBeChecked()
  await expect(page.locator('.event--user')).toHaveCount(1)

  // A batch invocation offers each child Session separately. Opening one keeps
  // the parent available, and a missing sibling reports an action error in place.
  const subagentTag = page.locator('.event-subagent-tag').first()
  await expect(page.locator('.event-subagent-tag')).toHaveCount(1)
  const rowsBeforeChildNavigation = await page.locator('.event-row').count()
  await subagentTag.click()
  const subagentOptions = page.locator('.event-subagent-options')
  await expect(subagentOptions.getByRole('button', { name: /worker-a/ })).toBeVisible()
  await expect(subagentOptions.getByRole('button', { name: /worker-b/ })).toBeVisible()
  await subagentOptions.getByRole('button', { name: /worker-a/ }).click()
  await expect(page.locator('.event-row.event--user .event-summary').filter({ hasText: 'Worker A child session' })).toBeVisible()
  await page.locator('.breadcrumb-back-btn').click()
  await expect(page.getByText('工具配对演示', { exact: true }).first()).toBeVisible()
  await expect(page.locator('.event-row')).toHaveCount(rowsBeforeChildNavigation)

  await page.locator('.event-subagent-tag').first().click()
  const actionError = page.locator('.action-error-strip')
  await page.locator('.event-subagent-options').getByRole('button', { name: /worker-b/ }).click()
  await expect(actionError).toBeVisible()
  await expect(actionError).toContainText('Failed to load subagent session')
  await expect(actionError).toContainText('No session file found for demo/subagent-artifacts/worker-b.jsonl')
  await expect(page.locator('.event-row')).toHaveCount(rowsBeforeChildNavigation)
  await expect(page.locator('.load-state.is-error')).toHaveCount(0)
  await page.locator('.lang-toggle-button').click()
  await expect(actionError).toContainText('加载子 Agent 会话失败')
  await expect(actionError).toContainText('No session file found for demo/subagent-artifacts/worker-b.jsonl')
  await page.locator('.lang-toggle-button').click()
  await expect(actionError).toContainText('Failed to load subagent session')
  await actionError.locator('button').click()
  await expect(actionError).toHaveCount(0)
  await expect(page.locator('.event-row')).toHaveCount(rowsBeforeChildNavigation)

  const columns = await page.locator('.session-sidebar, .main-stage, .inspector').evaluateAll((elements) => elements.map((element) => {
    const box = element.getBoundingClientRect()
    return { left: box.left, right: box.right }
  }))
  const [sidebarColumn, mainColumn, inspectorColumn] = columns
  if (!sidebarColumn || !mainColumn || !inspectorColumn) throw new Error('Expected three viewer columns')
  expect(sidebarColumn.right).toBeLessThanOrEqual(mainColumn.left + 1)
  expect(mainColumn.right).toBeLessThanOrEqual(inspectorColumn.left + 1)

  // The failed subagent jump sends a single resolve request to the server and is expected to 404.
  const expectedProbes = browserErrors.filter((entry) => /404 \(Not Found\) @ http:\/\/[^ ]+\/api\/resolve\?/.test(entry))
  expect(expectedProbes).toHaveLength(1)
  expect(browserErrors.filter((entry) => !expectedProbes.includes(entry))).toEqual([])
})

test('switches language to Chinese via header toggle and persists preference', async ({ page }) => {
  await page.goto('/#token=dev-token')
  await expect(page.locator('.warning-strip')).toContainText('1 parse warning')
  const langToggle = page.locator('.lang-toggle-button')
  await expect(langToggle).toBeVisible()

  // Toggle language to Chinese
  await langToggle.click()

  // Verify UI switched to Chinese
  await expect(page.locator('.warning-strip')).toContainText('1 条解析警告')
  await expect(page.getByRole('tab', { name: '内容' })).toBeVisible()
  await expect(page.locator('.filter-select-all')).toHaveText('全选')
  await expect(page.locator('.content-view').getByRole('button', { name: '复制' })).toHaveAttribute('title', '复制')

  // Verify persistence in localStorage
  const savedLocale = await page.evaluate(() => localStorage.getItem('pi_session_viewer_locale'))
  expect(savedLocale).toBe('zh-CN')

  // Reload page and confirm persisted preference remains Chinese
  await page.reload()
  await expect(page.locator('.warning-strip')).toContainText('1 条解析警告')
  await expect(page.locator('.filter-select-all')).toHaveText('全选')
  await expect(page.getByLabel('系统', { exact: true })).not.toBeChecked()
  await expect(page.locator('.content-view').getByRole('button', { name: '复制' })).toHaveAttribute('title', '复制')

  // Toggle back to English
  await page.locator('.lang-toggle-button').click()
  await expect(page.locator('.warning-strip')).toContainText('1 parse warning')
  await expect(page.locator('.filter-select-all')).toHaveText('Select all')
  const backLocale = await page.evaluate(() => localStorage.getItem('pi_session_viewer_locale'))
  expect(backLocale).toBe('en')
})

test('preserves semantic event colors in filters, timeline selection and inspector', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1200 })
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  await page.getByLabel('System', { exact: true }).check()

  const palette = [
    ['user', 'User', 'rgb(72, 92, 102)', 'rgb(244, 246, 247)'],
    ['assistant', 'Pi response', 'rgb(36, 107, 131)', 'rgb(242, 247, 249)'],
    ['system-prompt', 'System prompt', 'rgb(138, 79, 104)', 'rgb(253, 246, 249)'],
    ['tool-definitions', 'Tool definitions', 'rgb(47, 111, 143)', 'rgb(242, 246, 248)'],
    ['thinking', 'Thinking', 'rgb(118, 90, 154)', 'rgb(250, 248, 253)'],
    ['tool-call', 'Tool call', 'rgb(135, 84, 15)', 'rgb(252, 249, 243)'],
    ['tool-result', 'Tool result', 'rgb(47, 125, 87)', 'rgb(243, 248, 245)'],
    ['system', 'System', 'rgb(102, 113, 109)', 'rgb(245, 247, 246)'],
  ] as const
  for (const [kind, label, color, background] of palette) {
    const filter = page.getByLabel(label, { exact: true })
    await expect(filter).toHaveCSS('accent-color', color)
    await expect(filter.locator('..').locator('.filter-kind-icon')).toHaveCSS('color', color)
    const row = page.locator(`.event-row.event--${kind}${kind === 'tool-result' ? ':not(:has(.event-status.is-error))' : ''}`).first()
    await row.click()
    await expect(row.locator('.event-title-line strong')).toHaveCSS('color', color)
    await expect(row.locator('.track-dot')).toHaveCSS('color', color)
    await expect(row).toHaveCSS('border-left-color', color)
    for (const tab of ['Content', 'Raw']) {
      await page.getByRole('tab', { name: tab, exact: true }).click()
      const content = page.locator(`.inspector .content-body-wrap.event--${kind} pre`).first()
      await expect(content).toHaveCSS('background-color', background)
      await expect(content).toHaveCSS('border-left-color', color)
    }
  }
})
