import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'
import { chromium } from '@playwright/test'
import { createCodingTools } from '@earendil-works/pi-coding-agent'
import { terminateChild, waitForStdoutLine } from './child-process.mjs'

const run = promisify(execFile)
const projectRoot = process.cwd()
const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-preview-'))
const sessionDir = path.join(scratchDir, 'sessions')
const projectDir = path.join(sessionDir, 'ecommerce-api')

await mkdir(projectDir, { recursive: true })

const currentTools = new Map(createCodingTools(projectRoot).map(tool => [tool.name, tool]))
const previewToolDeclarations = ['bash', 'read', 'write'].map(name => {
  const tool = currentTools.get(name)
  if (!tool) throw new Error(`Pi does not expose the expected built-in tool: ${name}`)
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
})
previewToolDeclarations.push({
  name: 'pg_inspect',
  description: 'Inspect PostgreSQL query execution plans',
  parameters: { type: 'object', properties: { query: { type: 'string' } } },
})
const promptEntry = JSON.stringify({
  type: 'message',
  id: 'prompt-1',
  parentId: 'user-1',
  timestamp: '2026-03-15T14:20:01.050Z',
  message: {
    role: 'system',
    timestamp: 1773584401050,
    content: 'You are a coding assistant.',
    sections: {
      rules: 'Follow test-driven development (TDD)\nEnsure database connections and transactions are safely released',
      project_context: 'Use Vitest for unit tests. Run pgbench for load tests before and after changes.',
      skills: 'sql-optimization',
      addendum: 'Always verify database connection metrics after patching.',
    },
    toolsAdded: previewToolDeclarations,
  },
})

const session1Jsonl = `{"type":"session","version":3,"id":"ecommerce-perf-session","timestamp":"2026-03-15T14:20:00.000Z","cwd":"/work/ecommerce-api"}
{"type":"model_change","id":"model-1","parentId":null,"timestamp":"2026-03-15T14:20:00.100Z","provider":"anthropic","modelId":"claude-3-7-sonnet"}
{"type":"session_info","id":"info-1","parentId":"model-1","timestamp":"2026-03-15T14:20:00.150Z","name":"Profile query latency and fix connection leak"}
{"type":"message","id":"user-1","parentId":"info-1","timestamp":"2026-03-15T14:20:01.000Z","message":{"role":"user","timestamp":1773584401000,"content":"The checkout endpoint is experiencing query spikes under load. Can you profile the database queries and fix any connection pool leaks in the transaction runner?"}}
${promptEntry}
{"type":"message","id":"asst-1","parentId":"prompt-1","timestamp":"2026-03-15T14:20:02.000Z","message":{"role":"assistant","timestamp":1773584402000,"provider":"anthropic","model":"claude-3-7-sonnet","content":[{"type":"thinking","thinking":"I should first check the transaction error handler in src/db/pool.ts and run the checkout load benchmark to capture baseline latency."},{"type":"text","text":"I'll run the checkout benchmark and inspect the transaction handling in src/db/pool.ts."},{"type":"toolCall","id":"call-bench","name":"bash","arguments":{"command":"npm run bench:checkout"}},{"type":"toolCall","id":"call-read","name":"read","arguments":{"path":"src/db/pool.ts"}}]}}
{"type":"custom","id":"observation-1","parentId":"asst-1","timestamp":"2026-03-15T14:20:02.100Z","customType":"pi-session-viewer.observation","data":{"schemaVersion":2,"anchorEntryId":"prompt-1","assistantEntryId":"asst-1","system":{"kind":"native"},"tools":{"kind":"native"},"toolSources":[{"name":"bash","sourceInfo":{"source":"builtin","path":"builtin:bash"}},{"name":"read","sourceInfo":{"source":"builtin","path":"builtin:read"}},{"name":"write","sourceInfo":{"source":"builtin","path":"builtin:write"}},{"name":"pg_inspect","sourceInfo":{"source":"postgres-tools","path":"/work/.pi/extensions/postgres-tools.ts"}}]}}
{"type":"message","id":"res-read","parentId":"observation-1","timestamp":"2026-03-15T14:20:03.200Z","message":{"role":"toolResult","timestamp":1773584403200,"toolCallId":"call-read","toolName":"read","isError":false,"content":[{"type":"text","text":"// pool.ts\\nexport async function withTransaction(fn) {\\n  const client = await pool.connect();\\n  try {\\n    await client.query('BEGIN');\\n    const res = await fn(client);\\n    await client.query('COMMIT');\\n    return res;\\n  } catch (err) {\\n    await client.query('ROLLBACK');\\n    throw err; // Bug: missing client.release() in error catch block!\\n  }\\n}"}]}}
{"type":"message","id":"res-bench","parentId":"res-read","timestamp":"2026-03-15T14:20:04.500Z","message":{"role":"toolResult","timestamp":1773584404500,"toolCallId":"call-bench","toolName":"bash","isError":false,"content":[{"type":"text","text":"Running 50 concurrent workers for 5s...\\nRequests: 2,410 | Errors: 142 (Connection pool exhausted)\\np50: 68ms | p95: 490ms | p99: 1200ms"}]}}
{"type":"message","id":"asst-2","parentId":"res-bench","timestamp":"2026-03-15T14:20:05.500Z","message":{"role":"assistant","timestamp":1773584405500,"provider":"anthropic","model":"claude-3-7-sonnet","content":[{"type":"thinking","thinking":"The issue is clear: withTransaction releases the client on normal path, but on rollback error it throws without calling client.release(). We should use try/finally."},{"type":"text","text":"Found the leak: in \`withTransaction\`, \`client.release()\` is omitted when an error occurs during transaction execution, causing pool exhaustion under load. I will wrap connection release in a \`finally\` block and run tests."},{"type":"toolCall","id":"call-write","name":"write","arguments":{"path":"src/db/pool.ts","content":"updated transaction helper"}}]}}
{"type":"message","id":"res-write","parentId":"asst-2","timestamp":"2026-03-15T14:20:06.200Z","message":{"role":"toolResult","timestamp":1773584406200,"toolCallId":"call-write","toolName":"write","isError":false,"content":[{"type":"text","text":"Successfully wrote 48 lines to src/db/pool.ts"}]}}
{"type":"message","id":"asst-3","parentId":"res-write","timestamp":"2026-03-15T14:20:07.000Z","message":{"role":"assistant","timestamp":1773584407000,"provider":"anthropic","model":"claude-3-7-sonnet","content":[{"type":"toolCall","id":"call-test","name":"bash","arguments":{"command":"npm test"}}]}}
{"type":"message","id":"res-test","parentId":"asst-3","timestamp":"2026-03-15T14:20:08.500Z","message":{"role":"toolResult","timestamp":1773584408500,"toolCallId":"call-test","toolName":"bash","isError":false,"content":[{"type":"text","text":"✓ tests/pool.test.ts (6 tests)\\n✓ tests/checkout.test.ts (18 tests)\\n\\nTest Files 2 passed (2)\\nTests 24 passed (24)\\nDuration 1.28s"}]}}
{"type":"message","id":"asst-4","parentId":"res-test","timestamp":"2026-03-15T14:20:09.500Z","message":{"role":"assistant","timestamp":1773584409500,"provider":"anthropic","model":"claude-3-7-sonnet","content":[{"type":"text","text":"All 24 unit and transaction tests pass. I'll re-run the benchmark to confirm the fix under load."},{"type":"toolCall","id":"call-bench2","name":"bash","arguments":{"command":"npm run bench:checkout"}}]}}
{"type":"message","id":"res-bench2","parentId":"asst-4","timestamp":"2026-03-15T14:20:12.000Z","message":{"role":"toolResult","timestamp":1773584412000,"toolCallId":"call-bench2","toolName":"bash","isError":false,"content":[{"type":"text","text":"Running 50 concurrent workers for 5s...\\nRequests: 4,890 | Errors: 0\\np50: 18ms | p95: 42ms | p99: 64ms"}]}}
{"type":"message","id":"asst-5","parentId":"res-bench2","timestamp":"2026-03-15T14:20:13.000Z","message":{"role":"assistant","timestamp":1773584413000,"provider":"anthropic","model":"claude-3-7-sonnet","content":[{"type":"text","text":"Benchmark confirmed: 0 connection errors, throughput doubled to 4,890 req, and p95 latency reduced from 490ms to 42ms."}]}}
`

const session2Jsonl = `{"type":"session","version":3,"id":"ecommerce-idempotency-session","timestamp":"2026-03-14T11:00:00.000Z","cwd":"/work/ecommerce-api"}
{"type":"session_info","id":"info-2","parentId":null,"timestamp":"2026-03-14T11:00:00.100Z","name":"Implement idempotency keys for checkout payments"}
{"type":"message","id":"user-2","parentId":"info-2","timestamp":"2026-03-14T11:00:01.000Z","message":{"role":"user","timestamp":1773486001000,"content":"Add Redis-backed idempotency key validation to avoid duplicate charge requests."}}
{"type":"message","id":"asst-2","parentId":"user-2","timestamp":"2026-03-14T11:00:03.000Z","message":{"role":"assistant","timestamp":1773486003000,"content":[{"type":"text","text":"Implemented idempotency middleware with 24h TTL."}]}}
`

await writeFile(path.join(projectDir, 'perf.jsonl'), session1Jsonl + '\n')
await writeFile(path.join(projectDir, 'idempotency.jsonl'), session2Jsonl)

const standalonePath = path.join(projectRoot, 'dist', 'standalone', 'index.js')

const child = spawn(process.execPath, [standalonePath], {
  cwd: projectRoot,
  env: {
    ...process.env,
    PORT: '0',
    PI_CODING_AGENT_SESSION_DIR: sessionDir,
  },
  stdio: ['ignore', 'pipe', 'inherit'],
})

let browser
let failure
try {
  const startupLine = await waitForStdoutLine(child, line => line.includes('http://127.0.0.1:'))

  console.log('Server started:', startupLine)

  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    locale: 'en-US',
  })
  const page = await context.newPage()

  // Ensure localStorage is en
  await page.addInitScript(() => {
    localStorage.setItem('pi_session_viewer_locale', 'en')
  })

  const startupUrl = startupLine.match(/http:\/\/127\.0\.0\.1:\d+\/#\S+/)?.[0]
  if (!startupUrl) throw new Error('Preview server did not report its authenticated address')
  await page.goto(startupUrl, { waitUntil: 'networkidle' })

  const allScopeTab = page.getByRole('tab', { name: /^All/ })
  await allScopeTab.waitFor({ state: 'visible' })
  await allScopeTab.click()

  const sessionCard = page.getByText('Profile query latency and fix connection leak').first()
  await sessionCard.waitFor({ state: 'visible' })
  await sessionCard.click()

  const systemPromptRow = page.locator('.event--system-prompt').first()
  await systemPromptRow.waitFor({ state: 'visible' })
  await systemPromptRow.click()

  const compositionTab = page.getByRole('tab', { name: 'Composition' })
  await compositionTab.waitFor({ state: 'visible' })
  await compositionTab.click()

  const pngPath = path.join(scratchDir, 'preview-temp.png')
  const webpPath = path.join(projectRoot, 'assets', 'gallery-preview.webp')

  await page.screenshot({ path: pngPath })
  console.log('PNG captured:', pngPath)

  // Convert with cwebp to WebP (quality 90)
  await run('cwebp', ['-q', '90', pngPath, '-o', webpPath])
  console.log('WebP generated:', webpPath)

  console.log('Done!')
} catch (error) {
  failure = error
} finally {
  const cleanup = await Promise.allSettled([
    browser?.close(),
    terminateChild(child),
    rm(scratchDir, { recursive: true, force: true }),
  ])
  const failures = cleanup.filter(result => result.status === 'rejected')
  if (failures.length > 0) {
    const reasons = failures.map(result => result.reason)
    failure = failure
      ? new AggregateError([failure, ...reasons], 'Preview capture and cleanup failed')
      : new AggregateError(reasons, 'Preview cleanup failed')
  }
}

if (failure) throw failure
