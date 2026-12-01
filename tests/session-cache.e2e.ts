import { expect, test } from './helpers/playwright'

const cwd = '/work/demo'

/**
 * `versions` 模拟服务端提供的强文件版本标识；Catalog 与 Session payload 必须
 * 返回同一个 `fileVersion`，而 `modifiedAt` 只负责时间展示与排序。
 */
let versions: Record<string, string> = {}
let labels: Record<string, string> = {}
let titles: Record<string, string> = {}

function session(token: string) {
  return {
    token,
    id: token,
    title: titles[token] ?? `Session ${token}`,
    cwd,
    timestamp: '2026-01-01T00:00:00.000Z',
    modifiedAt: `2026-01-01T00:00:0${versions[token]}.000Z`,
    fileVersion: `version-${versions[token]}`,
    relativePath: `demo/${token}.jsonl`,
  }
}

function content(label: string): string {
  return [
    JSON.stringify({ type: 'session', version: 3, id: 'session', timestamp: '2026-01-01T00:00:00.000Z', cwd }),
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', timestamp: 1, content: label },
    }),
  ].join('\n')
}

test('a revisited session is served from the client cache', async ({ page }) => {
  versions = { alpha: '1', beta: '2' }
  labels = { alpha: 'Open session A', beta: 'Open session B' }
  titles = {}
  const requests: string[] = []

  await page.route('**/api/sessions', async (route) => {
    const sessions = Object.keys(versions).map(session)
    const latestModifiedAt = sessions.reduce(
      (latest, item) => item.modifiedAt.localeCompare(latest) > 0 ? item.modifiedAt : latest,
      sessions[0]?.modifiedAt ?? '',
    )
    await route.fulfill({
      json: {
        root: '/synthetic/sessions',
        currentCwd: cwd,
        projects: [{ cwd, name: 'demo', count: sessions.length, latestModifiedAt }],
        sessions,
        warnings: [],
      },
    })
  })
  await page.route('**/api/sessions/*', async (route) => {
    const token = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '')
    requests.push(token)
    if (!versions[token]) {
      await route.fulfill({ status: 404, json: { error: 'not found' } })
      return
    }
    const label = labels[token]
    if (label === undefined) throw new Error(`Missing content fixture for ${token}`)
    await route.fulfill({
      json: {
        token,
        relativePath: `demo/${token}.jsonl`,
        modifiedAt: session(token).modifiedAt,
        fileVersion: session(token).fileVersion,
        content: content(label),
      },
    })
  })

  await page.goto('/#token=dev-token&cwd=/work/demo')
  await expect(page.getByText('Open session A', { exact: true }).first()).toBeVisible()
  expect(requests).toEqual(['alpha'])

  const parses = () => page.evaluate(() => performance.getEntriesByName('pi-session-viewer:parse-session').length)

  // Visit the other session, then come back: neither a request nor a parse.
  await page.getByRole('option', { name: /Session beta/ }).click()
  await expect(page.getByText('Open session B', { exact: true }).first()).toBeVisible()
  const parsesAfterBoth = await parses()

  await page.getByRole('option', { name: /Session alpha/ }).click()
  await expect(page.getByText('Open session A', { exact: true }).first()).toBeVisible()
  expect(requests).toEqual(['alpha', 'beta'])
  expect(await parses()).toBe(parsesAfterBoth)

  // Catalog metadata refreshes independently from an unchanged body version.
  titles.alpha = 'Session alpha (renamed in catalog)'
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(page.getByRole('button', { name: 'Reload' })).toBeEnabled()
  await expect(page.locator('.session-item').filter({ hasText: 'Session alpha (renamed in catalog)' })).toBeVisible()
  expect(requests).toEqual(['alpha', 'beta'])
  expect(await parses()).toBe(parsesAfterBoth)

  // When alpha changes on disk, the catalog identity changes and refresh fetches
  // the body once; the updated entry is reused on later visits.
  versions.alpha = '3'
  labels.alpha = 'Open session A (updated)'
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(page.getByText('Open session A (updated)', { exact: true }).first()).toBeVisible()
  expect(requests).toEqual(['alpha', 'beta', 'alpha'])

  // What the reload stored is what a later visit hits.
  await page.getByRole('option', { name: /Session beta/ }).click()
  await expect(page.getByText('Open session B', { exact: true }).first()).toBeVisible()
  await page.getByRole('option', { name: /Session alpha/ }).click()
  await expect(page.getByText('Open session A (updated)', { exact: true }).first()).toBeVisible()
  expect(requests).toEqual(['alpha', 'beta', 'alpha'])
})
