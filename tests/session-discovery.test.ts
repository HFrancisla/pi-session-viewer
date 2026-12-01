import { appendFile, mkdtemp, mkdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizePath } from '../src/core/path'
import {
  buildProjectSummaries,
  disambiguateProjectNames,
  discoverSessionCatalog,
  openResolvedSessionFile,
  resolveAllowedSessionFile,
} from '../src/server/session-discovery'
import type { SessionListItem } from '../src/core/types'
import { encodeSessionToken } from '../src/core/session-token'
import { piSessionHeader } from './helpers/pi-session'

const directories: string[] = []

afterEach(async () => {
  while (directories.length) {
    await rm(directories.pop() as string, { recursive: true, force: true })
  }
})

describe('SessionCatalogDiscovery at Filesystem Seam', () => {
  describe('path normalization and disambiguation', () => {
    it('normalizes backslashes and trailing slashes', () => {
      expect(normalizePath('C:\\Users\\admin\\project\\')).toBe('C:/Users/admin/project')
      expect(normalizePath('/home/user/repo//')).toBe('/home/user/repo')
      expect(normalizePath('/')).toBe('/')
      expect(normalizePath('////')).toBe('/')
      expect(normalizePath('C:\\')).toBe('C:/')
      expect(normalizePath('C:/')).toBe('C:/')
      expect(normalizePath(null)).toBe('')
      expect(normalizePath('')).toBe('')
    })

    it('preserves single or distinct project basenames without extra prefix', () => {
      const names = disambiguateProjectNames([
        '/home/user/workspace/project-alpha',
        '/home/user/workspace/project-beta',
      ])
      expect(names.get('/home/user/workspace/project-alpha')).toBe('project-alpha')
      expect(names.get('/home/user/workspace/project-beta')).toBe('project-beta')
    })

    it('automatically adds parent directory prefix when basenames collide', () => {
      const names = disambiguateProjectNames([
        '/home/user/repo-one/server',
        '/home/user/repo-two/server',
        '/home/user/workspace/client',
      ])
      expect(names.get('/home/user/repo-one/server')).toBe('repo-one/server')
      expect(names.get('/home/user/repo-two/server')).toBe('repo-two/server')
      expect(names.get('/home/user/workspace/client')).toBe('client')
    })

    it('expands multiple directory levels when parent directories also collide', () => {
      const names = disambiguateProjectNames([
        '/home/user/work-a/packages/common',
        '/home/user/work-b/packages/common',
      ])
      expect(names.get('/home/user/work-a/packages/common')).toBe('work-a/packages/common')
      expect(names.get('/home/user/work-b/packages/common')).toBe('work-b/packages/common')
    })
  })

  describe('buildProjectSummaries', () => {
    const mockSessions: SessionListItem[] = [
      {
        token: 's1',
        id: '1',
        title: 'Session 1',
        cwd: '/home/user/repo-a/server',
        modifiedAt: '2026-09-10T10:00:00.000Z',
        fileVersion: 'fixture-version',
        relativePath: 'repo-a.jsonl',
      },
      {
        token: 's2',
        id: '2',
        title: 'Session 2',
        cwd: '/home/user/repo-a/server',
        modifiedAt: '2026-09-12T10:00:00.000Z',
        fileVersion: 'fixture-version',
        relativePath: 'repo-a-2.jsonl',
      },
      {
        token: 's3',
        id: '3',
        title: 'Session 3',
        cwd: '/home/user/repo-b/server',
        modifiedAt: '2026-09-11T10:00:00.000Z',
        fileVersion: 'fixture-version',
        relativePath: 'repo-b.jsonl',
      },
    ]

    it('groups sessions by unique cwd, disambiguates names, and sorts by activity', () => {
      const { projects, projectNames } = buildProjectSummaries(mockSessions)
      expect(projects).toHaveLength(2)
      const [firstProject, secondProject] = projects
      assert.ok(firstProject, 'expected the first project summary')
      assert.ok(secondProject, 'expected the second project summary')

      expect(firstProject.cwd).toBe('/home/user/repo-a/server')
      expect(firstProject.name).toBe('repo-a/server')
      expect(firstProject.count).toBe(2)

      expect(secondProject.cwd).toBe('/home/user/repo-b/server')
      expect(secondProject.name).toBe('repo-b/server')
      expect(secondProject.count).toBe(1)

      expect(projectNames.get('/home/user/repo-a/server')).toBe('repo-a/server')
      expect(projectNames.get('/home/user/repo-b/server')).toBe('repo-b/server')
    })

    it('sorts projects deterministically when their latest timestamps are equal', () => {
      const [firstSession] = mockSessions
      assert.ok(firstSession, 'expected a session fixture to clone')
      const tied = [
        { ...firstSession, token: 'z', cwd: '/work/zeta', modifiedAt: '2026-09-12T10:00:00.000Z', fileVersion: 'z-v1' },
        { ...firstSession, token: 'a', cwd: '/work/alpha', modifiedAt: '2026-09-12T10:00:00.000Z', fileVersion: 'a-v1' },
      ]

      expect(buildProjectSummaries(tied).projects.map((project) => project.cwd)).toEqual(['/work/alpha', '/work/zeta'])
    })

    it('keeps a filesystem root as a real project instead of folding it into Unknown', () => {
      const rootSession: SessionListItem = {
        token: 'root',
        id: 'root',
        title: 'Root session',
        cwd: '/',
        modifiedAt: '2026-09-12T10:00:00.000Z',
        fileVersion: 'fixture-version',
        relativePath: 'root.jsonl',
      }

      const { projects, projectNames } = buildProjectSummaries([rootSession])
      expect(projects).toEqual([{
        cwd: '/',
        name: '/',
        count: 1,
        latestModifiedAt: '2026-09-12T10:00:00.000Z',
      }])
      expect(projectNames.get('/')).toBe('/')
    })
  })

  describe('discoverSessionCatalog filesystem traversal', () => {
    it('allows a valid session path when the configured session root is the filesystem root', async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-root-boundary-test-'))
      directories.push(directory)
      const file = path.join(directory, 'session.jsonl')
      await writeFile(file, '{}\n')
      const filesystemRoot = path.parse(directory).root
      const relativePath = path.relative(filesystemRoot, file)

      const resolved = await resolveAllowedSessionFile(filesystemRoot, encodeSessionToken(relativePath))

      expect(resolved.absolute).toBe(await realpath(file))
      expect(resolved.relative).toBe(relativePath)
    })

    it('rejects a file replaced by an escaping symlink after path resolution', async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-open-race-test-'))
      directories.push(directory)
      const root = path.join(directory, 'sessions')
      await mkdir(root)
      const file = path.join(root, 'session.jsonl')
      await writeFile(file, '{}\n')
      await writeFile(path.join(directory, 'secret.jsonl'), 'secret\n')

      const resolved = await resolveAllowedSessionFile(root, encodeSessionToken('session.jsonl'))
      await rm(file)
      await symlink('../secret.jsonl', file)

      await expect(openResolvedSessionFile(resolved)).rejects.toThrow('outside allowed directory')
    })

    it('keeps the canonical session root pinned if the configured root symlink is retargeted', async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-root-race-test-'))
      directories.push(directory)
      const firstRoot = path.join(directory, 'first')
      const secondRoot = path.join(directory, 'second')
      const configuredRoot = path.join(directory, 'current')
      await mkdir(firstRoot)
      await mkdir(secondRoot)
      await writeFile(path.join(firstRoot, 'session.jsonl'), 'first\n')
      await writeFile(path.join(secondRoot, 'session.jsonl'), 'second\n')
      await symlink('first', configuredRoot)

      const resolved = await resolveAllowedSessionFile(configuredRoot, encodeSessionToken('session.jsonl'))
      await rm(configuredRoot)
      await symlink('second', configuredRoot)

      const opened = await openResolvedSessionFile(resolved)
      try {
        expect(await opened.handle.readFile({ encoding: 'utf8' })).toBe('first\n')
        expect(opened.root).toBe(await realpath(firstRoot))
      } finally {
        await opened.handle.close()
      }
    })

    it('reads a late session_info title beyond the catalog prefix', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-title-test-'))
      directories.push(root)
      const file = path.join(root, 'large.jsonl')
      const headerLine = piSessionHeader('large', '2026-01-01T10:00:00.000Z', '/work/demo')
      const user = JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: 'Fallback title' } })
      const filler = JSON.stringify({ type: 'custom', id: 'fill', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z', customType: 'filler', data: 'x'.repeat(300_000) })
      const info = JSON.stringify({ type: 'session_info', id: 'info', parentId: 'fill', timestamp: '2026-01-01T10:00:03.000Z', name: 'Late title' })
      await writeFile(file, [headerLine, user, filler, info].join('\n') + '\n')

      const result = await discoverSessionCatalog(root)
      expect(result.sessions[0]?.title).toBe('Late title')
    })

    it('uses the latest late session_info title when scanning from the file tail', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-latest-title-test-'))
      directories.push(root)
      const file = path.join(root, 'large.jsonl')
      const lines = [
        piSessionHeader('large', '2026-01-01T10:00:00.000Z', '/work/demo'),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: 'Fallback title' } }),
        JSON.stringify({ type: 'custom', id: 'fill', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z', customType: 'filler', data: 'x'.repeat(300_000) }),
        JSON.stringify({ type: 'session_info', id: 'old-info', parentId: 'fill', timestamp: '2026-01-01T10:00:03.000Z', name: 'Old title' }),
        JSON.stringify({ type: 'session_info', id: 'new-info', parentId: 'old-info', timestamp: '2026-01-01T10:00:04.000Z', name: 'Newest title' }),
      ]
      await writeFile(file, `${lines.join('\n')}\n`)

      const result = await discoverSessionCatalog(root)
      expect(result.sessions[0]?.title).toBe('Newest title')
    })

    it('treats a late empty session_info name as an explicit clear and falls back to the current branch title', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-cleared-title-test-'))
      directories.push(root)
      const file = path.join(root, 'large.jsonl')
      const lines = [
        piSessionHeader('large', '2026-01-01T10:00:00.000Z', '/work/demo'),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: 'Fallback title' } }),
        JSON.stringify({ type: 'custom', id: 'fill', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z', customType: 'filler', data: 'x'.repeat(300_000) }),
        JSON.stringify({ type: 'session_info', id: 'old-info', parentId: 'fill', timestamp: '2026-01-01T10:00:03.000Z', name: 'Old title' }),
        JSON.stringify({ type: 'session_info', id: 'clear-info', parentId: 'old-info', timestamp: '2026-01-01T10:00:04.000Z', name: '' }),
      ]
      await writeFile(file, `${lines.join('\n')}\n`)

      const result = await discoverSessionCatalog(root)
      expect(result.sessions[0]?.title).toBe('Fallback title')
    })

    it('reuses an append-only named title but still notices a later explicit clear', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-title-cache-test-'))
      directories.push(root)
      const file = path.join(root, 'large.jsonl')
      const lines = [
        piSessionHeader('large', '2026-01-01T10:00:00.000Z', '/work/demo'),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: 'Fallback title' } }),
        JSON.stringify({ type: 'session_info', id: 'info', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z', name: 'Stable title' }),
      ]
      await writeFile(file, `${lines.join('\n')}\n`)
      expect((await discoverSessionCatalog(root)).sessions[0]?.title).toBe('Stable title')

      await appendFile(file, `${JSON.stringify({
        type: 'custom',
        id: 'large-tail',
        parentId: 'info',
        timestamp: '2026-01-01T10:00:03.000Z',
        customType: 'filler',
        data: 'x'.repeat(300_000),
      })}\n`)
      expect((await discoverSessionCatalog(root)).sessions[0]?.title).toBe('Stable title')

      await appendFile(file, `${JSON.stringify({
        type: 'session_info',
        id: 'clear-info',
        parentId: 'large-tail',
        timestamp: '2026-01-01T10:00:04.000Z',
        name: '',
      })}\n`)
      expect((await discoverSessionCatalog(root)).sessions[0]?.title).toBe('Fallback title')
    })

    it('finds a late title before a following JSONL record that spans many scan chunks', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-tail-chunk-test-'))
      directories.push(root)
      const file = path.join(root, 'large.jsonl')
      const lines = [
        piSessionHeader('large', '2026-01-01T10:00:00.000Z', '/work/demo'),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: 'Fallback title' } }),
        JSON.stringify({ type: 'custom', id: 'prefix-fill', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z', customType: 'filler', data: 'p'.repeat(300_000) }),
        JSON.stringify({ type: 'session_info', id: 'info', parentId: 'prefix-fill', timestamp: '2026-01-01T10:00:03.000Z', name: 'Title before tail' }),
        JSON.stringify({ type: 'custom', id: 'tail-fill', parentId: 'info', timestamp: '2026-01-01T10:00:04.000Z', customType: 'filler', data: 't'.repeat(400_000) }),
      ]
      await writeFile(file, `${lines.join('\n')}\n`)

      const result = await discoverSessionCatalog(root)
      expect(result.sessions[0]?.title).toBe('Title before tail')
    })

    it('uses the first user message as fallback even when that JSONL record exceeds the catalog prefix', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-large-first-user-test-'))
      directories.push(root)
      const file = path.join(root, 'large-user.jsonl')
      const content = 'u'.repeat(300_000)
      const lines = [
        piSessionHeader('large-user', '2026-01-01T10:00:00.000Z', '/work/demo'),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content } }),
      ]
      await writeFile(file, `${lines.join('\n')}\n`)

      const result = await discoverSessionCatalog(root)
      expect(result.sessions[0]?.title).toBe(`${'u'.repeat(92)}…`)
    })

    it('uses the current branch for the fallback title instead of the first user in file order', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-branch-title-test-'))
      directories.push(root)
      const file = path.join(root, 'branched.jsonl')
      const lines = [
        piSessionHeader('branched', '2026-01-01T10:00:00.000Z', '/work/demo'),
        JSON.stringify({ type: 'message', id: 'old-root', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: 'Abandoned branch title' } }),
        JSON.stringify({ type: 'message', id: 'current-root', parentId: null, timestamp: '2026-01-01T10:00:02.000Z', message: { role: 'user', content: 'Current branch title' } }),
      ]
      await writeFile(file, `${lines.join('\n')}\n`)

      const result = await discoverSessionCatalog(root)
      expect(result.sessions[0]?.title).toBe('Current branch title')
    })

    it('uses the first user message on the current branch when that branch has multiple user turns', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-first-branch-user-title-test-'))
      directories.push(root)
      const file = path.join(root, 'multi-turn.jsonl')
      const lines = [
        piSessionHeader('multi-turn', '2026-01-01T10:00:00.000Z', '/work/demo'),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: 'First branch prompt' } }),
        JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T10:00:02.000Z', message: { role: 'assistant', content: 'First answer' } }),
        JSON.stringify({ type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T10:00:03.000Z', message: { role: 'user', content: 'Later branch prompt' } }),
        JSON.stringify({ type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-01-01T10:00:04.000Z', message: { role: 'assistant', content: 'Second answer' } }),
      ]
      await writeFile(file, `${lines.join('\n')}\n`)

      const result = await discoverSessionCatalog(root)
      expect(result.sessions[0]?.title).toBe('First branch prompt')
    })

    it('discovers top-level sessions, excludes subagents/mirrors, and pre-groups catalog', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-catalog-test-'))
      directories.push(root)

      const writeSession = async (relPath: string, id: string, cwd: string, extra: Record<string, unknown> = {}) => {
        const fullPath = path.join(root, relPath)
        await mkdir(path.dirname(fullPath), { recursive: true })
        const content = `${piSessionHeader(id, '2026-01-01T10:00:00.000Z', cwd, extra)}\n`
        await writeFile(fullPath, content)
        await utimes(fullPath, new Date('2026-01-02T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z'))
      }

      // Valid sessions
      await writeSession('repo-a/session-1.jsonl', 's1', '/work/repo-a/server')
      await writeSession('repo-a/session-2.jsonl', 's2', '/work/repo-a/server')
      await writeSession('repo-b/session-3.jsonl', 's3', '/work/repo-b/server')
      await writeSession('repo-c/session-4.jsonl', 's4', '/work/client')
      await writeSession('repo-a/forked.jsonl', 'forked', '/work/repo-a/server', { parentSession: '/tmp/source.jsonl' })

      // Subagent / excluded sessions
      await writeSession('subagent-artifacts/child.jsonl', 'sub-1', '/work/repo-a/server', { parentSession: 's1' })
      await writeSession('repo-a/subagents/run-0.jsonl', 'sub-2', '/work/repo-a/server')
      await writeSession('11111111-1111-4111-8111-111111111111/run-0/session.jsonl', 'run-0', '/work/repo-a/server')
      await writeSession('repo-a/run_transcript.jsonl', 'mirror', '/work/repo-a/server')
      await writeSession('events.jsonl', 'events', '/work/repo-a/server')

      const result = await discoverSessionCatalog(root, '/work/repo-b/server')

      expect(result.sessions.map((s) => s.id).sort()).toEqual(['forked', 'mirror', 's1', 's2', 's3', 's4'])
      const sameTimestampPaths = result.sessions
        .filter((session) => session.modifiedAt === result.sessions[0]?.modifiedAt)
        .map((session) => session.relativePath)
      expect(sameTimestampPaths).toEqual([...sameTimestampPaths].sort())
      expect(result.projects).toHaveLength(3)

      const repoA = result.projects.find((p) => p.cwd === '/work/repo-a/server')
      const repoB = result.projects.find((p) => p.cwd === '/work/repo-b/server')
      const client = result.projects.find((p) => p.cwd === '/work/client')

      expect(repoA?.count).toBe(4)
      expect(repoA?.name).toBe('repo-a/server')
      expect(repoB?.count).toBe(1)
      expect(repoB?.name).toBe('repo-b/server')
      expect(client?.count).toBe(1)
      expect(client?.name).toBe('client')

      // Pre-assigned projectName on sessions
      const s1 = result.sessions.find((s) => s.id === 's1')
      expect(s1?.projectName).toBe('repo-a/server')

      // Initial session token matches preferred currentCwd
      expect(result.initialSessionToken).toBe(result.sessions.find((s) => s.id === 's3')?.token)

      const nested = await discoverSessionCatalog(path.join(root, 'repo-a'))
      expect(nested.sessions.map((s) => s.relativePath).sort()).toEqual(['forked.jsonl', 'run_transcript.jsonl', 'session-1.jsonl', 'session-2.jsonl'])
      expect(nested.sessions.every((s) => s.projectName === 'server')).toBe(true)
      expect(result.sessions.find((s) => s.id === 's1')?.projectName).toBe('repo-a/server')
      const refreshed = await discoverSessionCatalog(root)
      expect(refreshed.sessions.find((s) => s.id === 's1')?.projectName).toBe('repo-a/server')
    })
  })
})
