import { expect, test } from './helpers/playwright'

const projectCwds = [
  '/work/project-a',
  '/work/project-b',
  '/work/project-c',
  '/work/project-d',
]

function projectCwdAt(index: number): string {
  const cwd = projectCwds[index]
  if (!cwd) throw new Error(`Expected a project cwd at index ${index}.`)
  return cwd
}

function syntheticSessions() {
  return Array.from({ length: 400 }, (_, offset) => {
    const number = offset + 1
    const cwd = projectCwdAt(Math.floor(offset / 100))
    const token = `synthetic-${String(number).padStart(3, '0')}`
    const timestamp = new Date(Date.UTC(2026, 0, 1, 0, number)).toISOString()

    return {
      token,
      id: token,
      title: `Synthetic session ${number}`,
      cwd,
      timestamp,
      modifiedAt: timestamp,
      fileVersion: token,
      relativePath: `${cwd.slice('/work/'.length)}/${token}.jsonl`,
    }
  })
}

function sessionContent(number: number, cwd: string) {
  const token = `synthetic-${String(number).padStart(3, '0')}`
  const timestamp = '2026-01-01T00:00:00.000Z'
  return [
    JSON.stringify({ type: 'session', version: 3, id: token, timestamp, cwd }),
    JSON.stringify({ type: 'session_info', id: 'info', parentId: null, timestamp, name: `Synthetic session ${number}` }),
    JSON.stringify({
      type: 'message',
      id: 'user',
      parentId: 'info',
      timestamp,
      message: { role: 'user', timestamp: Date.parse(timestamp), content: `Open synthetic session ${number}` },
    }),
  ].join('\n')
}

test('virtualizes the 400-session catalog across scope, filtering, selection and navigation', async ({ page }) => {
  const sessions = syntheticSessions()
  const projects = projectCwds.map((cwd) => {
    const projectSessions = sessions.filter((session) => session.cwd === cwd)
    return {
      cwd,
      name: cwd.split('/').at(-1) ?? cwd,
      count: projectSessions.length,
      latestModifiedAt: projectSessions.at(-1)?.modifiedAt ?? '',
    }
  })
  const sessionByToken = new Map(sessions.map((session) => [session.token, session]))

  await page.route('**/api/sessions', async (route) => {
    await route.fulfill({
      json: {
        root: '/synthetic/sessions',
        currentCwd: projectCwdAt(0),
        projects,
        sessions,
        warnings: [],
      },
    })
  })
  await page.route('**/api/sessions/*', async (route) => {
    const token = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '')
    const session = sessionByToken.get(token)
    if (!session) {
      await route.fulfill({ status: 404, json: { error: 'Synthetic session not found' } })
      return
    }
    const number = Number(token.slice('synthetic-'.length))
    await route.fulfill({
      json: {
        token,
        relativePath: session.relativePath,
        modifiedAt: session.modifiedAt,
        fileVersion: session.fileVersion,
        content: sessionContent(number, session.cwd),
      },
    })
  })

  await page.goto('/#token=dev-token')

  const sessionList = page.locator('.session-list')
  await expect(page.getByRole('tab', { name: 'Current Project (100)' })).toHaveAttribute('aria-selected', 'true')
  await expect(sessionList.locator('.session-item').first()).toContainText('Synthetic session 1')
  await expect(page.locator('.header-session strong')).toHaveText('Synthetic session 1')
  expect(await sessionList.locator('.session-item').count()).toBeLessThan(40)

  await page.getByRole('tab', { name: 'All (400)' }).click()
  const projectFilter = page.getByRole('combobox', { name: 'Filter by project' })
  await projectFilter.selectOption(projectCwdAt(1))
  await expect(sessionList.locator('.session-item').first()).toContainText('Synthetic session 101')
  expect(await sessionList.locator('.session-item').count()).toBeLessThan(40)

  await page.getByRole('tab', { name: 'Current Project (100)' }).click()
  await expect(page.getByRole('tab', { name: 'Current Project (100)' })).toHaveAttribute('aria-selected', 'true')
  await expect(sessionList.locator('.session-item').first()).toContainText('Synthetic session 1')

  await page.getByRole('tab', { name: 'All (400)' }).click()
  const allProjectsOption = page.getByRole('option', { name: 'All projects (400)' })
  await expect(allProjectsOption).toBeAttached()
  await projectFilter.selectOption('')
  await expect(sessionList.locator('.session-item').first()).toContainText('Synthetic session 1')

  await sessionList.focus()
  await expect(sessionList).toHaveAttribute('role', 'listbox')
  await page.keyboard.press('End')
  await expect(sessionList).toHaveAttribute('aria-activedescendant', 'session-option-399')
  await expect(sessionList.locator('#session-option-399')).toContainText('Synthetic session 400')
  await page.keyboard.press('Enter')
  await expect(sessionList.locator('#session-option-399')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.header-session strong')).toHaveText('Synthetic session 400')

  await sessionList.evaluate((element) => { element.scrollTop = element.scrollHeight })

  const lastSession = sessionList.locator('.session-item').filter({ hasText: 'Synthetic session 400' })
  await expect(lastSession).toBeVisible()
  expect(await sessionList.locator('.session-item').count()).toBeLessThan(40)
  await lastSession.click()
  await expect(lastSession).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.header-session strong')).toHaveText('Synthetic session 400')

  await sessionList.evaluate((element) => { element.scrollTop = 0 })
  await page.getByRole('tab', { name: 'All (400)' }).focus()
  await expect(sessionList).not.toBeFocused()
  await sessionList.focus()
  await expect(sessionList).toBeFocused()
  await expect(sessionList).not.toHaveAttribute('aria-activedescendant', 'session-option-399')
  const visibleActive = await sessionList.getAttribute('aria-activedescendant')
  expect(visibleActive).not.toBeNull()
  expect(await page.evaluate((id) => document.getElementById(id ?? '') !== null, visibleActive)).toBe(true)
  await page.keyboard.press('Enter')
  await expect(page.locator('.header-session strong')).not.toHaveText('Synthetic session 400')


})
