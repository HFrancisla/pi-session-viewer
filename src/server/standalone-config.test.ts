import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveStandaloneSessionRoot } from './standalone-config'

const originalAgentDir = process.env.PI_CODING_AGENT_DIR
const originalSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
const directories: string[] = []

afterEach(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir
  if (originalSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
  else process.env.PI_CODING_AGENT_SESSION_DIR = originalSessionDir
  while (directories.length) {
    const directory = directories.pop()
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
})

async function workspace(): Promise<{ root: string; agentDir: string; cwd: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-config-'))
  directories.push(root)
  const agentDir = path.join(root, 'agent')
  const cwd = path.join(root, 'project')
  await mkdir(path.join(cwd, '.pi'), { recursive: true })
  await mkdir(agentDir, { recursive: true })
  process.env.PI_CODING_AGENT_DIR = agentDir
  delete process.env.PI_CODING_AGENT_SESSION_DIR
  return { root, agentDir, cwd }
}

describe('resolveStandaloneSessionRoot', () => {
  it('uses Pi default storage beneath the active agent directory', async () => {
    const { agentDir, cwd } = await workspace()
    expect(await resolveStandaloneSessionRoot(cwd)).toBe(path.join(agentDir, 'sessions'))
  })

  it('uses Pi merged project settings instead of reimplementing settings.json', async () => {
    const { root, agentDir, cwd } = await workspace()
    const globalSessions = path.join(root, 'global-sessions')
    const projectSessions = path.join(root, 'project-sessions')
    await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ sessionDir: globalSessions }))
    await writeFile(path.join(cwd, '.pi', 'settings.json'), JSON.stringify({ sessionDir: projectSessions }))

    expect(await resolveStandaloneSessionRoot(cwd)).toBe(projectSessions)
  })

  it('gives PI_CODING_AGENT_SESSION_DIR precedence over Pi settings', async () => {
    const { root, agentDir, cwd } = await workspace()
    const configuredSessions = path.join(root, 'configured-sessions')
    const explicitSessions = path.join(root, 'explicit-sessions')
    await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ sessionDir: configuredSessions }))
    process.env.PI_CODING_AGENT_SESSION_DIR = explicitSessions

    expect(await resolveStandaloneSessionRoot(cwd)).toBe(explicitSessions)
  })
})
