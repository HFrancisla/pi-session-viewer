import { getPackageDir, VERSION } from '@earendil-works/pi-coding-agent'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Access to the installed `@earendil-works/pi-coding-agent` package.
 *
 * Public package location/version come from Pi's own API. Tests that deliberately
 * validate an internal contract still load that internal module by absolute path,
 * and fail loudly if Pi changes its layout.
 */
export const PI_PACKAGE_DIR = getPackageDir()
export const PI_VERSION = VERSION

export async function importPiInternal<T>(relativePath: string): Promise<T> {
  const target = path.join(PI_PACKAGE_DIR, relativePath)
  try {
    return (await import(pathToFileURL(target).href)) as T
  } catch (error) {
    throw new Error(
      `Cannot load Pi internal "${relativePath}" from ${PI_PACKAGE_DIR}. ` +
        `Pi changed its package layout; update tests/helpers/pi-runtime.ts. ` +
        `Original error: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

export interface PiSystemPromptModule {
  buildSystemPrompt(options: Record<string, unknown>): string
  buildSystemPromptSections(options: Record<string, unknown>): Record<string, string>
  normalizeBuildSystemPromptOptions?(input: Record<string, unknown>): {
    selectedTools: string[]
    promptGuidelines: string[]
  }
}

export function loadPiSystemPrompt(): Promise<PiSystemPromptModule> {
  return importPiInternal<PiSystemPromptModule>('dist/core/system-prompt.js')
}
