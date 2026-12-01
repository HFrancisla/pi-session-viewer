import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'line',
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: {
    command: 'npm run dev',
    env: {
      PORT: '0',
      PI_SESSION_VIEWER_DEV_TOKEN: 'dev-token',
      PI_CODING_AGENT_SESSION_DIR: 'tests/fixtures/sessions',
    },
    wait: {
      stdout: /http:\/\/127\.0\.0\.1:(?<pi_session_viewer_test_port>\d+)\//,
    },
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
