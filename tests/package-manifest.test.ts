import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface PackageManifest {
  name?: string
  private?: boolean
  keywords?: string[]
  files?: string[]
  license?: string
  repository?: { type?: string; url?: string }
  homepage?: string
  bugs?: { url?: string }
  author?: string
  publishConfig?: { access?: string }
  peerDependencies?: Record<string, string>
  engines?: { node?: string }
  pi?: { extensions?: string[]; image?: string }
  scripts?: Record<string, string>
}

async function readManifest(): Promise<PackageManifest> {
  const packagePath = fileURLToPath(new URL('../package.json', import.meta.url))
  return JSON.parse(await readFile(packagePath, 'utf8')) as PackageManifest
}

describe('published Pi package manifest', () => {
  it('declares a public installable package with a production extension entrypoint', async () => {
    const manifest = await readManifest()

    expect(manifest.name).toBe('@hfrancisla/pi-session-viewer')
    expect(manifest.private).toBeUndefined()
    expect(manifest.license).toBe('MIT')
    expect(manifest.keywords).toEqual(expect.arrayContaining(['pi-package']))
    expect(manifest.files).toEqual(expect.arrayContaining([
      'dist',
      'README.md',
      'README.zh-CN.md',
      'THIRD_PARTY_LICENSES.md',
      'LICENSE',
    ]))
    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.7.0')
    expect(manifest.engines?.node).toBe('>=26.0.0')
    expect(manifest.pi?.extensions).toEqual(['./dist/extension/index.js'])
    expect(manifest.pi?.image).toMatch(/^https:\/\/raw\.githubusercontent\.com\/hfrancisla\/pi-session-viewer\//)
    expect(manifest.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/HFrancisla/pi-session-viewer.git',
    })
    expect(manifest.homepage).toContain('github.com/HFrancisla/pi-session-viewer')
    expect(manifest.bugs?.url).toContain('github.com/HFrancisla/pi-session-viewer/issues')
    expect(manifest.author).toBe('hfrancisla')
    expect(manifest.publishConfig?.access).toBe('public')
    expect(manifest.scripts?.verify).toBeTruthy()
    expect(manifest.scripts?.['capture:preview']).toBe('node scripts/capture-preview.mjs')
    expect(manifest.scripts?.build).toBe('node scripts/artifact-build.mjs all')
    expect(manifest.scripts?.['build:pi']).toBe('node scripts/artifact-build.mjs pi')
    expect(manifest.scripts?.dev).toBe('npm run dev:web')
    expect(manifest.scripts?.['dev:web']).toBe('tsx src/server/dev-server.ts')
    expect(manifest.scripts?.['dev:pi']).toBe('node scripts/dev-pi.mjs')
    expect(manifest.scripts?.['dev:pi:extension']).toBe('node scripts/build-extension.mjs --watch')
    expect(manifest.scripts?.['dev:pi:web']).toBe('node scripts/build-web.mjs --watch')
    expect(manifest.scripts?.clean).toBe('node scripts/clean.mjs')
    expect(manifest.scripts?.['check:pi']).toBe('node scripts/check-pi-artifacts.mjs')
    expect(manifest.scripts?.['check:security']).toBe('npm audit --audit-level=high')
    expect(manifest.scripts?.verify).toContain('npm run check:security')
    expect(manifest.scripts?.verify).toContain('npm run check:pi')
    expect(manifest.scripts?.prepare).toBe('npm run build:pi')
    expect(manifest.scripts?.prepack).toContain('npm run check')
    expect(manifest.scripts?.prepack).toContain('npm run check:security')
    expect(manifest.scripts?.prepack).toContain('npm run test')
    expect(manifest.scripts?.prepack).toContain('npm run build')
    expect(manifest.scripts?.prepack).toContain('npm run test:package')
  })
})
