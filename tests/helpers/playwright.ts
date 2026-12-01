import { expect, test as base } from '@playwright/test'

export { expect }

export const test = base.extend({
  baseURL: async ({ browserName: _browserName }, use) => {
    const port = process.env.PI_SESSION_VIEWER_TEST_PORT
    if (!port) throw new Error('Playwright web server did not expose its runtime port.')
    await use(`http://127.0.0.1:${port}`)
  },
})
