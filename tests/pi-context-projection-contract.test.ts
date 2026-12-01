import { existsSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { getPath, parseSessionJsonl } from '../src/core/session-parser'
import { buildSessionView } from '../src/core/session-view'
import type { ContextProjection } from '../src/core/types'
import { computeContextProjections, loadPiContextApi, resetPiContextApiCache } from '../src/server/context-projection'
import { discoverSessionCatalog } from '../src/server/session-discovery'
import { PI_VERSION } from './helpers/pi-runtime'

type PiContextApi = NonNullable<Awaited<ReturnType<typeof loadPiContextApi>>>

function requireProjection(
  projections: Record<string, ContextProjection> | undefined,
  leafId: string | null,
  message = 'Expected a projection for the selected branch.',
): ContextProjection {
  assert.ok(leafId, 'expected the parsed session to have a current branch')
  const projection = projections?.[leafId]
  assert.ok(projection, message)
  return projection
}

function requirePiApi(api: PiContextApi | undefined): PiContextApi {
  assert.ok(api, 'expected the installed Pi context projection API')
  return api
}

/**
 * Context-projection contract.
 *
 * The viewer must never decide for itself what the model saw: `computeContextProjections`
 * has to agree with Pi's own `buildSessionProjection`. These tests use the installed
 * Pi (and real sessions on this machine when present) as the source of truth.
 */

/** Where this machine keeps Pi sessions; the real-data tests are skipped without it. */
const SESSIONS_ROOT = path.join(os.homedir(), '.pi', 'agent', 'sessions')
const HAS_REAL_SESSIONS = existsSync(SESSIONS_ROOT)
  && readdirSync(SESSIONS_ROOT, { recursive: true })
    .some((entry) => String(entry).endsWith('.jsonl'))

async function readFixture(name: string): Promise<string> {
  return readFile(path.join('tests', 'fixtures', name), 'utf8')
}

async function realSessionFiles(): Promise<string[]> {
  const catalog = await discoverSessionCatalog(SESSIONS_ROOT)
  return catalog.sessions.map(session => path.resolve(catalog.root, session.relativePath))
}

describe(`Pi contract: the projection comes from Pi ${PI_VERSION}`, () => {
  it('loads Pi\'s public package-root buildSessionProjection', async () => {
    resetPiContextApiCache()
    const api = requirePiApi(await loadPiContextApi())
    expect(typeof api.buildSessionProjection).toBe('function')
  })

  // Skipped (visibly) where no Pi sessions exist, instead of passing vacuously.
  // This walks up to 200 local sessions, so it needs more than Vitest's 5s default.
  it.skipIf(!HAS_REAL_SESSIONS)('agrees with Pi on every branch of every real session it can read', async () => {
    const api = requirePiApi(await loadPiContextApi())

    const files = await realSessionFiles()
    expect(files.length, 'this test is skipped without real sessions').toBeGreaterThan(0)
    const sample = files.slice(0, 200)

    let compared = 0
    for (const file of sample) {
      const content = await readFile(file, 'utf8')
      const ours = await computeContextProjections(content, file)

      const entries = api.parseSessionEntries(content)
      const parsed = parseSessionJsonl(content, file)
      for (const branch of parsed.branches) {
        const reference = api.buildSessionProjection(entries, branch.leafId)
        const projectedIds = new Set(reference.entries.map((entry) => entry.sourceEntry.id).filter(Boolean))
        const referenceExcluded = reference.entries
          .filter(
            (entry) =>
              entry.messages.length === 0 &&
              ['message', 'custom_message', 'compaction', 'branch_summary'].includes(entry.sourceEntry.type ?? '')
          )
          .map((entry) => {
            const id = entry.sourceEntry.id
            assert.ok(id, 'expected every excluded Pi source entry to have an id')
            return id
          })
        for (const entry of getPath(parsed.entries, branch.leafId)) {
          if (['message', 'custom_message', 'compaction', 'branch_summary'].includes(entry.type) && !projectedIds.has(entry.id)) {
            referenceExcluded.push(entry.id)
          }
        }
        referenceExcluded.sort()

        const projection = requireProjection(
          ours,
          branch.leafId,
          `${path.basename(file)} branch ${branch.leafId} missing from our projection`,
        )
        expect(Object.keys(projection.excluded).sort()).toEqual(referenceExcluded)
        compared += 1
      }
    }
    expect(compared, 'no branch was compared against Pi').toBeGreaterThan(0)
  }, 30_000)
})

describe('context projection: fixture sessions', () => {
  it('marks the entry a context edit removed and leaves its raw record intact', async () => {
    const content = await readFixture('context-edit/session.jsonl')
    const projections = await computeContextProjections(content, 'context-edit/session.jsonl')
    expect(projections).toBeDefined()

    const parsed = parseSessionJsonl(content, 'context-edit/session.jsonl')
    const projection = requireProjection(projections, parsed.currentLeafId)

    const omitted = Object.entries(projection.excluded).filter(([, exclusion]) => exclusion.state === 'omitted')
    expect(omitted).toHaveLength(1)
    const omittedEntry = omitted[0]
    assert.ok(omittedEntry, 'expected the single omitted entry')
    const [entryId, exclusion] = omittedEntry
    expect(exclusion.editId).toBe('ctx-edit')

    // The raw record is untouched: it is in the file and in the timeline, marked.
    expect(parsed.entries.some((entry) => entry.id === entryId)).toBe(true)
    const view = buildSessionView(parsed, parsed.currentLeafId, projection)
    const marked = view.events.filter((event) => event.contextExclusion)
    expect(marked.map((event) => event.entryId)).toEqual([entryId])
    const markedEvent = marked[0]
    assert.ok(markedEvent, 'expected the omitted entry to have a timeline row')
    expect(markedEvent.contextExclusion).toEqual({ state: 'omitted', editId: 'ctx-edit' })
  })

  it('reports the model-visible message count for the branch', async () => {
    const content = await readFixture('context-edit/session.jsonl')
    const api = await loadPiContextApi()
    const projections = await computeContextProjections(content, 'fixture')
    const parsed = parseSessionJsonl(content, 'fixture')
    const piApi = requirePiApi(api)
    const entries = piApi.parseSessionEntries(content)
    const reference = piApi.buildSessionProjection(entries, parsed.currentLeafId)

    expect(requireProjection(projections, parsed.currentLeafId).messageCount).toBe(
      reference.entries.reduce((total, entry) => total + entry.messages.length, 0)
    )
  })

  it('excludes nothing when a session has no context edits', async () => {
    // Minimal session without edits: the contract is that our excluded set equals
    // Pi's own set of context-producing entries with no messages (here: empty).
    const content = [
      JSON.stringify({ type: 'session', version: 3, id: 'plain', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/work/demo' }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', timestamp: 1767261601000, content: 'hi' } }),
      JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z', message: { role: 'assistant', timestamp: 1767261602000, stopReason: 'stop', provider: 'demo', model: 'm', content: [{ type: 'text', text: 'hello' }] } }),
    ].join('\n')

    const api = await loadPiContextApi()
    const projections = await computeContextProjections(content, 'plain')
    expect(projections).toBeDefined()

    const parsed = parseSessionJsonl(content, 'plain')
    const piApi = requirePiApi(api)
    const reference = piApi.buildSessionProjection(piApi.parseSessionEntries(content), parsed.currentLeafId)
    const referenceExcluded = reference.entries
      .filter((entry) => entry.messages.length === 0 && entry.sourceEntry.type === 'message')
      .map((entry) => entry.sourceEntry.id)

    expect(Object.keys(requireProjection(projections, parsed.currentLeafId).excluded).sort()).toEqual(referenceExcluded.sort())
    expect(referenceExcluded).toEqual([])
  })

  it('marks raw history removed by compaction as not in persisted model context', async () => {
    const content = [
      JSON.stringify({ type: 'session', version: 3, id: 'compacted', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/work/demo' }),
      JSON.stringify({ type: 'message', id: 'u-old', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', timestamp: 1767261601000, content: 'old prompt' } }),
      JSON.stringify({ type: 'message', id: 'a-old', parentId: 'u-old', timestamp: '2026-01-01T10:00:02.000Z', message: { role: 'assistant', timestamp: 1767261602000, stopReason: 'stop', provider: 'demo', model: 'm', content: [{ type: 'text', text: 'old answer' }] } }),
      JSON.stringify({ type: 'message', id: 'u-kept', parentId: 'a-old', timestamp: '2026-01-01T10:00:03.000Z', message: { role: 'user', timestamp: 1767261603000, content: 'keep me' } }),
      JSON.stringify({ type: 'compaction', id: 'compact', parentId: 'u-kept', timestamp: '2026-01-01T10:00:04.000Z', summary: 'Earlier context summary', firstKeptEntryId: 'u-kept', tokensBefore: 120 }),
      JSON.stringify({ type: 'message', id: 'u-new', parentId: 'compact', timestamp: '2026-01-01T10:00:05.000Z', message: { role: 'user', timestamp: 1767261605000, content: 'new prompt' } }),
    ].join('\n')

    const parsed = parseSessionJsonl(content, 'compacted')
    const projection = requireProjection(await computeContextProjections(content, 'compacted'), parsed.currentLeafId)
    const view = buildSessionView(parsed, parsed.currentLeafId, projection)

    expect(projection.excluded).toMatchObject({
      'u-old': { state: 'not-in-context' },
      'a-old': { state: 'not-in-context' },
    })
    expect(projection.excluded['u-kept']).toBeUndefined()
    expect(view.events.filter((event) => event.contextExclusion).map((event) => event.entryId)).toEqual(
      expect.arrayContaining(['u-old', 'a-old']),
    )
  })

  it('projects every exposed branch instead of dropping branches after an arbitrary cap', async () => {
    const lines: unknown[] = [
      { type: 'session', version: 3, id: 'many-branches', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/work/demo' },
      { type: 'message', id: 'root', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', timestamp: 1767261601000, content: 'root' } },
    ]
    for (let i = 0; i < 12; i += 1) {
      lines.push({ type: 'message', id: `leaf-${i}`, parentId: 'root', timestamp: `2026-01-01T10:00:${String(i + 2).padStart(2, '0')}.000Z`, message: { role: 'assistant', timestamp: 1767261602000 + i, stopReason: 'stop', provider: 'demo', model: 'm', content: [{ type: 'text', text: String(i) }] } })
    }
    const content = lines.map(line => JSON.stringify(line)).join('\n')
    const parsed = parseSessionJsonl(content, 'many')
    const projections = await computeContextProjections(content, 'many')

    expect(parsed.branches.length).toBeGreaterThan(8)
    expect(Object.keys(projections ?? {}).sort()).toEqual(parsed.branches.map(branch => branch.leafId).sort())
  })

  it('is branch relative: the same entry is omitted on one branch only', async () => {
    // demo/demo.jsonl omits `assistant` on its current branch; the older branch
    // still reaches that entry, so it must not be marked there.
    const content = await readFixture('sessions/demo/demo.jsonl')
    const projections = await computeContextProjections(content, 'demo/demo.jsonl')
    const parsed = parseSessionJsonl(content, 'demo/demo.jsonl')
    const current = requireProjection(projections, parsed.currentLeafId)
    const other = Object.values(projections ?? {}).find((projection) => projection.leafId !== parsed.currentLeafId)

    expect(Object.keys(current.excluded)).toEqual(['assistant'])
    assert.ok(other, 'the demo fixture should keep an older branch')
    expect(Object.keys(other.excluded)).toEqual([])
  })

  it('attributes an omitted entry to the edit on each branch, not the last edit in the file', async () => {
    const original = await readFixture('context-edit/session.jsonl')
    const alternate = JSON.stringify({ type: 'context_edit', id: 'alternate-edit', parentId: 'a-failed', timestamp: '2026-01-01T10:00:10.000Z', targetId: 'a-failed', replacement: null })
    const content = `${original.trimEnd()}\n${alternate}\n`
    const projections = await computeContextProjections(content)
    const parsed = parseSessionJsonl(original)
    expect(requireProjection(projections, parsed.currentLeafId).excluded['a-failed']).toEqual({ state: 'omitted', editId: 'ctx-edit' })
    const alternateProjection = projections?.['alternate-edit']
    assert.ok(alternateProjection, 'expected the alternate edit branch projection')
    expect(alternateProjection.excluded['a-failed']).toEqual({ state: 'omitted', editId: 'alternate-edit' })
  })

  it('shows nothing rather than guessing when Pi is unavailable', async () => {
    const content = await readFixture('context-edit/session.jsonl')
    expect(await computeContextProjections(content, 'fixture', async () => undefined)).toBeUndefined()
  })
})

describe('context projection: units the UI reports', () => {
  it('counts excluded entries per turn, matching the branch summary', async () => {
    // One omitted entry expanding into several events must count once, so the
    // turn note and the branch summary agree.
    const content = [
      JSON.stringify({ type: 'session', version: 3, id: 'units', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/work/demo' }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', timestamp: 1767261601000, content: 'go' } }),
      JSON.stringify({
        type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z',
        message: {
          role: 'assistant', timestamp: 1767261602000, stopReason: 'error', errorMessage: '502', provider: 'demo', model: 'm',
          content: [
            { type: 'thinking', thinking: 'planning' },
            { type: 'text', text: 'starting' },
            { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'npm test' } },
            { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'npm run build' } },
          ],
        },
      }),
      JSON.stringify({ type: 'context_edit', id: 'e1', parentId: 'a1', timestamp: '2026-01-01T10:00:03.000Z', targetId: 'a1', replacement: null }),
    ].join('\n')

    const projections = await computeContextProjections(content, 'units')
    const parsed = parseSessionJsonl(content, 'units')
    const projection = requireProjection(projections, parsed.currentLeafId)
    const view = buildSessionView(parsed, parsed.currentLeafId, projection)

    const markedRows = view.events.filter((event) => event.contextExclusion)
    expect(markedRows.length, 'the omitted entry expands into several rows').toBeGreaterThan(1)
    expect(new Set(markedRows.map((event) => event.entryId)).size).toBe(1)

    const excludedEntries = Object.values(projection.excluded).filter((entry) => entry.state === 'omitted').length
    expect(excludedEntries).toBe(1)
    const turnCounts = view.turns.map((turn) => turn.contextExcludedCount ?? 0)
    expect(turnCounts.reduce((total, count) => total + count, 0)).toBe(excludedEntries)
  })
})

describe('context projection: the links the viewer shows', () => {
  it('links an edit to the entry Pi keeps out of context, on the fixture', async () => {
    const content = await readFixture('context-edit/session.jsonl')
    const projections = await computeContextProjections(content, 'fixture')
    const parsed = parseSessionJsonl(content, 'fixture')
    const projection = requireProjection(projections, parsed.currentLeafId)
    const view = buildSessionView(parsed, parsed.currentLeafId, projection)
    const edit = view.events.find((event) => event.entryId === 'ctx-edit')

    expect(edit?.contextEdit).toEqual({
      targetEntryId: 'a-failed',
      targetOnBranch: true,
    })
    expect(edit?.summary).toContain('我先跑一遍测试')
  })
})

describe('context projection: exclusions the viewer must not invent', () => {
  it('attributes an omission to the edit that caused it', async () => {
    const content = await readFixture('context-edit/session.jsonl')
    const projections = await computeContextProjections(content, 'fixture')
    assert.ok(projections, 'expected context projections for the fixture branches')
    const projectionsWithEdit: ContextProjection[] = Object.values(projections)

    for (const projection of projectionsWithEdit) {
      for (const exclusion of Object.values(projection.excluded)) {
        if (exclusion.state === 'omitted') {
          expect(exclusion.editId, 'an omission must name its context edit').toBeTruthy()
        } else {
          expect(exclusion.editId, 'a non-edit exclusion must not name an edit').toBeUndefined()
        }
      }
    }
  })
})
