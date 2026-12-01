import os from 'node:os'
import path from 'node:path'
import { importPiPackageRoot } from '../host/pi-runtime'

interface PiSettingsManager {
  getSessionDir(): string | undefined
}

interface PiConfigApi {
  getAgentDir(): string
  SettingsManager: {
    create(cwd: string, agentDir?: string): PiSettingsManager
  }
}

function isPiConfigApi(module: unknown): module is PiConfigApi {
  if (!module || typeof module !== 'object') return false
  const candidate = module as Record<string, unknown>
  if (typeof candidate.getAgentDir !== 'function' || typeof candidate.SettingsManager !== 'function') return false
  return typeof Reflect.get(candidate.SettingsManager, 'create') === 'function'
}

function resolveConfiguredPath(value: string): string {
  const expanded = value === '~' || value.startsWith('~/')
    ? path.join(os.homedir(), value.slice(2))
    : value
  return path.resolve(expanded)
}

/** Resolve standalone storage from Pi's public settings API without bundling the Pi runtime. */
export async function resolveStandaloneSessionRoot(cwd = process.cwd()): Promise<string> {
  const explicitSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
  if (explicitSessionDir) return resolveConfiguredPath(explicitSessionDir)

  const pi = await importPiPackageRoot<PiConfigApi>(isPiConfigApi)
  if (pi) {
    const agentDir = pi.getAgentDir()
    const configuredSessionDir = pi.SettingsManager.create(cwd, agentDir).getSessionDir()
    return configuredSessionDir ? path.resolve(configuredSessionDir) : path.join(agentDir, 'sessions')
  }

  const configuredAgentDir = process.env.PI_CODING_AGENT_DIR
  const agentDir = configuredAgentDir
    ? resolveConfiguredPath(configuredAgentDir)
    : path.join(os.homedir(), '.pi', 'agent')
  return path.join(agentDir, 'sessions')
}
