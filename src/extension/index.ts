import { version as packageVersion } from '../../package.json'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { fileURLToPath } from 'node:url'
import { registerSessionViewerCommand } from './commands'
import registerObservation from './observation'
import { openDefaultBrowser } from './open-browser'
import { createServerController, type ServerController } from './server-controller'

export interface ExtensionDependencies {
  controller?: ServerController
  webRoot?: string
  openBrowser?: (url: string) => Promise<void> | void
}

export function registerExtension(pi: ExtensionAPI, dependencies: ExtensionDependencies = {}): void {
  registerObservation(pi)

  const controller = dependencies.controller ?? createServerController({
    webRoot: dependencies.webRoot ?? fileURLToPath(new URL('../web/', import.meta.url)),
    version: packageVersion,
    openBrowser: dependencies.openBrowser ?? openDefaultBrowser,
  })

  registerSessionViewerCommand(pi, controller)

  pi.on('session_shutdown', async () => {
    await controller.stop()
  })
}

export default function extension(pi: ExtensionAPI): void {
  registerExtension(pi)
}
