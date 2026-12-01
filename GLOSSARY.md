# Pi Session Viewer 领域术语（Glossary）

本文件仅定义当前实现中使用的概念。中文用于描述与沟通，括号中的英文及代码标识用于定位源码。

## 会话与项目（Sessions and Projects）

**会话（Session）**：Pi Agent 一次运行形成的 JSONL 记录，可以包含线性历史和分支。源码类型为 `ParsedSession`；不要与单次轮次混淆。

**轮次（Turn）**：由一条用户消息触发、包含随后 Assistant、Thinking 和工具交互的完整交互单元。源码类型为 `TimelineTurn`。

**项目（Project）**：工作目录 `cwd` 归一化后相同的会话集合，不等同于 Git 仓库。

**存储（Storage）**：Pi 管理 JSONL 会话文件；Viewer 无独立数据库或迁移，目录元数据和响应缓存均为内存缓存。

**文件版本（File Version / `fileVersion`）**：服务端根据文件设备、inode、ctime、mtime 与大小生成的不透明版本标识，用于目录元数据、响应缓存和浏览器解析缓存的一致失效。`modifiedAt` 只承担展示与排序职责，不参与“文件是否变化”的正确性判断。

**会话目录（Session Catalog）**：将可独立浏览的 Pi Session 按项目索引；普通 Fork/Clone 的 `parentSession` 不影响目录可见性。仅明确的子代理目录/运行路径从顶层目录排除，子会话仍可从父会话中的已记录引用打开。

**消歧项目名（Disambiguated Project Name）**：多个项目目录具有相同 basename 时，用最少的路径片段生成可区分的名称，而不是统一显示完整绝对路径。

## 时间轴与选择（Timeline and Selection）

**桌面工作区（Desktop Workspace）**：会话目录、时间轴和详情常驻三栏，面向宽度不小于 1024px 的桌面浏览器；事件筛选直接展示全部选项。

**可见事件（Visible Event）**：属于当前分支且通过事件类型过滤的事件。是否可见不决定 Inspector 是否选中该事件。

**选中事件（Selected Event）**：Inspector 当前展示详情的事件。过滤器隐藏对应时间轴行时仍可保持选中；主动跳转可恢复该类型的可见性。

**焦点事件（Focused Event）**：键盘导航当前定位的可见事件。移动焦点不会自动改变选中事件。

**会话视图（Session View）**：指定分支上的时间轴、轮次与统计投影（`SessionView`）。`buildSessionView` 负责构建，事件过滤、选中与焦点在 Web 端分别维护。

**工具因果关系（Tool Causality）**：工具调用（`tool-call`）和结果（`tool-result`）按调用标识配对，时间轴展示对应关系；不根据文本相似性推断配对。

## 提示词与上下文（Prompts and Context）

**持久化系统状态（Persisted System State）**：Pi 原生会话记录中的 System Message、命名分区与工具声明，沿指定分支重放系统消息及压缩检查点所得的状态。它只描述 Pi 已持久化的运行时事实，不等同于 Provider 最终请求。对应字段缺少可靠请求观测时，Viewer 可将它作为明确标识的 Native fallback 展示；一旦该字段存在可靠 Request State，就不同时展示原生状态。

**请求观测状态（Observed Request State）**：Viewer 在自身 `before_provider_request` Hook 位置从 Provider Payload 中提取的 System/Developer 指令和工具声明。它描述 Viewer 实际看到的请求形态；排在 Viewer 之后的扩展仍可继续修改 Payload，因此未被 Viewer 看见的修改不属于观测事实。

**有效展示状态（Effective Display State / `EffectiveDisplayState`）**：针对某个 Assistant 请求逐字段解析出的 Viewer 当前展示状态。每个字段优先使用可靠的 `value`、`native` 或可独立解析的 `reference` 请求观测；缺少可靠观测、坏引用或 `unknown` 时，若该位置存在 Pi 持久化状态则使用 `native-fallback`；两者都不存在才为 Unknown。Native fallback 只是历史分析的替代展示，不升级为 Request State。一个字段的观测失败不会使另一个字段失效；明确空数组或空文本是已知 Request State，不会被原生非空状态覆盖。

**补充观测（Supplemental Observation）**：`pi-session-viewer.observation` 自定义记录，当前结构使用 `schemaVersion: 2`、`anchorEntryId`、`assistantEntryId`、`system`、`tools`，以及可选 `piVersion` 和 `toolSources`。读取时只接受当前结构和非空白关联标识，不接纳未知顶层字段或历史工具/来源字段；单个请求字段损坏时降级为 Unknown，来源元数据损坏时仅丢弃来源。`piVersion` 只是 best-effort 宿主诊断元数据；无法探测版本时仍保存真实且可可靠关联的请求观测，不伪造版本。每个成功完成且可可靠关联的已观测请求都会追加记录；失败、中止或关联不可靠的请求不写入完成事实。

**观测字段（Observation Field）**：补充观测中 System Prompt 或工具声明的字段语义。`native` 表示请求值与对应原生状态可确认一致；`value` 保存实际观测值；`reference` 指向同分支更早、可独立解析且值相同的 `value` 或 `native` 事实；`unknown` 表示该字段无法可靠观测。引用不得指向未来、其他分支、其他会话或另一条引用。

**请求锚点（Request Anchor）**：`before_provider_request` 时的分支叶节点。补充观测同时记录完成请求对应的 Assistant 条目 ID；两者共同用于验证请求与 Assistant 的关联，跨越其他 Assistant、System Message 或压缩边界的候选不作为可靠关联。

**提示词分区（Prompt Section）**：原生 System Message 的 `sections` 键值对；保留名称和原文，`null` 表示删除。Composition 不按语义猜测分区，而是逐分区验证：某个原生 section 的原文只有在实际观测到的 System/Developer 指令中唯一、边界对齐且不与其他候选重叠时，才作为已验证分区展示；角色转换不影响验证。未匹配的实际请求文本仍按原始 System/Developer 指令片段保留。

**历史提示词差异（Historical Prompt Diff）**：只比较当前字段与前一份连续、同证据类型的展示状态。Request observation 与 Native fallback 之间不做历史 Diff，来源切换或中间出现 Unknown 时重新建立 baseline。Prompt 的 Vanilla 仍是独立参考，不属于历史 baseline。原生 System Message 本身不生成时间线事件。

**历史工具差异（Historical Tool Definitions Diff）**：按工具名比较连续同证据类型的前后两份 Tool Definitions，区分新增、删除和 Provider/Pi API 声明变化；注册来源变化不属于工具声明 Diff。没有可比较 baseline 时不显示 Diff 标签。

**Vanilla 默认基准（Vanilla Baseline）**：构建时由 Pi 自身提示词构建器与默认内置工具生成的版本化参考提示词，不含扩展、项目指令、Skills 或自定义配置。它是独立比较基准，不用于补写未知历史状态。

**工具注册来源（Tool Registration Provenance）**：请求观测中与实际观测工具名称对应的注册来源元数据。来源只在该请求能够确认时用于 Tool Definitions 与工具调用详情。Native fallback 可以展示 Pi 原生工具声明，但不继承观测来源，也不把 fallback schema 注入工具调用详情。

**Provider 工具声明（Provider Tool Declaration）**：实际 Payload 中某个工具的协议级声明。Viewer 只保存每个工具自身的声明对象及用于展示的规范化名称、描述和参数，不保存完整 Provider Payload。

**上下文编辑（Context Edit）**：Pi 的追加式 `context_edit` 条目，针对未来模型上下文指定 `targetId` 与 `replacement`。`replacement: null` 表示排除目标，非空替换表示替换内容；原 JSONL 条目本身不会被就地改写。

**上下文投影（Context Projection）**：调用 Pi 自身的 `buildSessionProjection` 得到指定分支根据持久化记录构建的模型上下文，包括上下文编辑、压缩和排除效果；不包含 Viewer 未持久化的请求级事实。若无法调用 Pi API，就不展示猜测的投影结果。

**上下文排除（Context Exclusion）**：某个原始记录未产生持久化模型上下文消息。`omitted` 表示由明确的上下文编辑排除，`not-in-context` 表示其他原因，例如记录位于最新压缩保留范围之前，或旧压缩条目在当前投影中不再贡献摘要；界面只标记原记录，不将其删除。

**上下文编辑关联（Context Edit Link）**：连接 `context_edit` 与其唯一 `targetId` 对应条目，通过编辑侧的 `targetEntryId` 与目标条目上的 `Context Exclusion.editId` 实现双向定位。编辑归属仅来自当前分支的 Pi 原生投影，不使用其他分支上的编辑。

**用量条目（Usage Entry）**：Pi 的 `usage` 条目，可记录不附着于 Assistant 消息的模型用量，如 `kind: "cache_warm"`；不参与 LLM 上下文。

## 子代理与错误（Subagents and Errors）

**子代理目标解析（Subagent Target Resolution）**：子代理引用可以指向可运行的子会话或仅供阅读的转录镜像。优先尝试 `<parent-session-dir>/<runId>/run-0/session.jsonl`，再检查已记录的产物路径；仅真正的 Pi Session 才允许作为会话打开。每次进入子会话都重新解析目标并以服务端返回的 `fileVersion` 校验浏览器解析缓存，避免正在追加的子会话被旧缓存快照遮蔽。

**操作错误（Action Error）**：一次动作失败（例如子代理产物不存在）时显示在时间轴上方的可关闭提示；不替换或清空当前已打开的会话。

## 当前验证约束（Verification Gates）

- `src/core/native-state.test.ts` 验证历史状态、分支、工具和压缩语义。
- `tests/pi-entry-contract.test.ts` 根据当前 Pi 包内的 `docs/session-format.md` 检查支持的会话条目类型。
- `tests/pi-tool-provenance-contract.test.ts` 以 Pi 自身的合成来源 API 校验工具来源分类。
- `tests/pi-context-projection-contract.test.ts` 比较 Pi 的原生上下文投影与 Viewer 展示；本机没有真实会话时，对应真实会话用例明确跳过。
- `tests/pi-live-roundtrip.test.ts` 运行真实 Pi CLI，使用本地模拟 Provider 检查原生重放与补充观测及多轮执行。
- `npm run check:sessions` 对照 Pi 原生投影校验历史系统状态，统计未知状态、忽略的 Viewer 记录及上下文编辑；报告解析诊断和契约不一致，无已知样本时明确提示。
- `npm run verify` 执行单元与契约测试、正式构建、发布包检查和桌面浏览器端到端测试。
