import assert from 'node:assert/strict'
import { expect, test } from './helpers/playwright'

test('scope tabs have keyboard navigation and a named panel', async ({ page }) => {
  await page.goto('/#token=dev-token')
  const current = page.getByRole('tab', { name: 'Current Project (1)' })
  const all = page.getByRole('tab', { name: 'All (1)' })
  const panel = page.getByRole('tabpanel', { name: 'Current Project (1)' })
  await expect(panel).toBeVisible()
  await expect(current).toHaveAttribute('aria-controls', 'sidebar-sessions-panel')
  await current.focus()
  await page.keyboard.press('ArrowRight')
  await expect(all).toBeFocused()
  await expect(all).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('#sidebar-sessions-panel')).toHaveAttribute('aria-labelledby', 'sidebar-scope-all')
  await page.keyboard.press('Home')
  await expect(current).toBeFocused()
  await expect(current).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('End')
  await expect(all).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(current).toBeFocused()
})

test('a fresh panel token clears a stale project override from the previous launch', async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('pi-session-viewer.initial-cwd', '/workspace/stale-project')
  })

  await page.goto('/#token=dev-token')

  await expect(page.getByRole('tab', { name: 'Current Project (1)' })).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('pi-session-viewer.initial-cwd'))).toBeNull()
})

test('all event filters are directly reachable at minimum desktop width', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 844 })
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  const group = page.getByRole('group', { name: 'Event filter' })
  const options = group.getByRole('checkbox')
  await expect(options).toHaveCount(8)
  for (const option of await options.all()) {
    await expect(option).toBeVisible()
    const box = await option.boundingBox()
    const bounds = await group.boundingBox()
    assert.ok(box, 'expected a visible filter option bounding box')
    assert.ok(bounds, 'expected a visible filter group bounding box')
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1)
  }
  const first = options.first()
  const checked = await first.isChecked()
  await first.click()
  expect(await first.isChecked()).toBe(!checked)
  await first.click()
  expect(await first.isChecked()).toBe(checked)
})

test('catalog preserves and exposes every warning instead of silently truncating the list', async ({ page }) => {
  await page.route('**/api/sessions', async (route) => {
    const original = await (await route.fetch()).json()
    await route.fulfill({ json: { ...original, warnings: ['First path could not be read', 'Second path could not be read'] } })
  })
  await page.goto('/#token=dev-token')
  const warnings = page.locator('.sidebar-warning-list')
  await expect(warnings.locator('summary')).toHaveText('2 session catalog warnings')
  await warnings.locator('summary').click()
  await expect(warnings.locator('li')).toHaveCount(2)
  await expect(warnings).toContainText('Second path could not be read')
})

test('Chinese UI localizes generated metadata but not the raw transcript', async ({ page }) => {
  await page.route('**/api/sessions', async (route) => {
    const original = await (await route.fetch()).json()
    const projects = original.projects.map((project: Record<string, unknown>, index: number) => (
      index === 0 ? { ...project, name: 'User' } : project
    ))
    const sessions = original.sessions.map((session: Record<string, unknown>) => ({
      ...session,
      projectName: 'User',
    }))
    await route.fulfill({ json: { ...original, projects, sessions } })
  })
  await page.route('**/api/sessions/*', async (route) => {
    const original = await (await route.fetch()).json()
    const content = String(original.content).split('\n').map((line) => {
      if (!line.includes('"type":"label"')) return line
      const record = JSON.parse(line) as Record<string, unknown>
      return JSON.stringify({ ...record, label: 'User' })
    }).join('\n')
    await route.fulfill({ json: { ...original, content } })
  })
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  await page.locator('.lang-toggle-button').click()
  await expect(page.locator('.event--system-prompt .event-title-line strong').first()).toHaveText('系统提示词')
  await expect(page.locator('.event--system-prompt .event-summary').first()).toContainText('You are a coding assistant')
  await page.locator('.event-row.event--user').first().click()
  await expect(page.getByRole('tab', { name: '原始数据' })).toBeVisible()
  await expect(page.locator('.event-row.event--user .event-summary')).toContainText('检查测试是否通过')
  await expect(page.locator('#branch-select option', { hasText: 'User' })).toHaveText('User')
  await expect(page.locator('#branch-select option', { hasText: '当前分支' })).toHaveText('当前分支')
  await page.getByRole('tab', { name: '全部 (1)' }).click()
  await expect(page.locator('.session-item').first()).toContainText('User')
  await expect(page.locator('.session-item').first()).not.toContainText('用户')
})

test('missing-token guidance remains usable after a desktop session', async ({ page }) => {
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  await page.evaluate(() => sessionStorage.clear())
  await page.reload()
  await expect(page.locator('.load-state h1')).toHaveText('Panel access token required')
  await expect(page.locator('.load-state')).toContainText('Run /session-viewer in Pi')
})

test('timeline grid preserves independent subagent buttons and keyboard selection', async ({ page }) => {
  await page.goto('/#token=dev-token')
  await expect(page.locator('.event-row').first()).toBeVisible()
  const grid = page.getByRole('grid', { name: 'Session timeline' })
  await expect(grid.getByRole('row').first()).toBeVisible()
  const subagent = page.locator('.event-subagent-tag').first()
  await subagent.focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('.event-subagent-options')).toBeVisible()
  await expect(subagent).toBeFocused()
  const menu = page.locator('.event-subagent-options')
  const anchor = await subagent.boundingBox()
  const popup = await menu.boundingBox()
  assert.ok(anchor, 'expected a visible subagent anchor')
  assert.ok(popup, 'expected a visible subagent popup')
  expect(popup.x).toBeGreaterThanOrEqual(0)
  expect(popup.y).toBeGreaterThanOrEqual(0)
  const viewport = page.viewportSize()
  assert.ok(viewport, 'expected a configured desktop viewport')
  expect(popup.x + popup.width).toBeLessThanOrEqual(viewport.width)
  expect(popup.y + popup.height).toBeLessThanOrEqual(viewport.height)
  expect(popup.y >= anchor.y + anchor.height || popup.y + popup.height <= anchor.y).toBe(true)
  await expect(subagent).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Tab')
  await expect(menu.getByRole('button').first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(subagent).toBeFocused()
  await expect(subagent).toHaveAttribute('aria-expanded', 'false')
  await subagent.click()
  await expect(menu).toBeVisible()
  await page.locator('.inspector-heading').click()
  await expect(menu).toBeHidden()
  await grid.focus()
  await page.keyboard.press('ArrowDown')
  await expect(grid).toHaveAttribute('aria-activedescendant', /^event-row-/)
  await page.keyboard.press('Enter')
  await expect(page.locator('.inspector-heading p')).not.toHaveText('Select an event')
})

test('language switch identifies both the current and target languages', async ({ page }) => {
  await page.goto('/#token=dev-token')
  const button = page.locator('.lang-toggle-button')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(button).toHaveAttribute('aria-label', 'Language: English. Switch to Chinese')
  await button.click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await expect(button).toHaveAttribute('aria-label', '当前语言：中文，切换为英语')
  await button.click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(button).toHaveAttribute('aria-label', 'Language: English. Switch to Chinese')
})
