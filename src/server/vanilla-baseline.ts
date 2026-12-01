import { createCodingTools, getPackageDir, VERSION } from '@earendil-works/pi-coding-agent'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { VanillaBaseline } from '../core/vanilla-baseline'

type PromptAwareTool = ReturnType<typeof createCodingTools>[number] & {
  promptSnippet?: string
  promptGuidelines?: string[]
}

// 在构建/开发服务启动时调用 Pi 自己的构建器，不在浏览器加载 Node 运行时。
export async function loadVanillaBaseline(): Promise<VanillaBaseline> {
  const directory = getPackageDir()
  const load = (relative: string) => import(pathToFileURL(join(directory, relative)).href)
  // Pi 包根尚未导出完整默认提示词分区构建器，因此仅在构建期隔离读取它。
  // 默认内置工具及其 prompt 元数据直接使用 Pi 公开 API。
  const { buildSystemPromptSections } = await load('dist/core/system-prompt.js')
  const definitions = createCodingTools('__PI_VIEWER_CWD__') as PromptAwareTool[]
  const sections = buildSystemPromptSections({
    cwd: '__PI_VIEWER_CWD__',
    selectedTools: definitions.map(tool => tool.name),
    toolSnippets: Object.fromEntries(definitions.filter(tool => tool.promptSnippet).map(tool => [tool.name, tool.promptSnippet])),
    toolGuidelines: Object.fromEntries(definitions.map(tool => [tool.name, tool.promptGuidelines ?? []])),
    contextFiles: [], skills: [],
  }) as Record<string, string>
  // 安装路径和工作目录不是插件修改；以标记替代构建机器路径。
  const docs = sections.docs
  if (docs === undefined) throw new Error('Pi vanilla baseline did not include docs.')
  sections.docs = docs.split(directory).join('__PI_VIEWER_PACKAGE__')
  return { version: VERSION, sections }
}
