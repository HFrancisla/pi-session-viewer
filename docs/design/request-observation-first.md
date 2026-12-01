# 请求观测与原生证据

## 请求观测

扩展在 `before_provider_request` 接收 Pi 已构建的 Provider Payload，并只读取 Viewer 所需事实，不返回替代 Payload。提取器根据 Payload 结构识别当前协议，覆盖 OpenAI Completions、OpenAI Responses 与 Anthropic Messages 的 System/Developer 指令、顶层工具声明及协议允许的中途工具更新。普通 User/Tool 文本不作为系统指令。

观测只描述 Viewer Hook 位置实际看到的 Payload。若另一个扩展排在 Viewer 之后，它可以继续修改发送请求；Viewer 不把未看到的后续修改记录成事实。线程续传等 Payload 未携带完整 System 或 Tools 前缀时，对应字段为 Unknown，而不是空值。

`pi-session-viewer.observation` 当前字段为：

- `schemaVersion: 2`、`anchorEntryId`、`assistantEntryId`，以及可选诊断元数据 `piVersion`；
- `system` 与 `tools` 各自使用 `native | value | reference | unknown`；
- `toolSources` 在工具字段可观测时记录同名工具的注册来源，无法确认的来源为 `null`。

读取补充观测时只接受当前结构。`native` 只在捕获时已严格确认请求值与对应原生状态一致时使用；它仍是可靠 Request State，而不是运行时 fallback。`value` 保存实际请求片段或工具声明；`reference` 只指向当前分支更早且自身为 `value` 或 `native` 的相同事实；`unknown` 表示该字段无法可靠判断。引用不形成链，也不跨未来、分支或会话。

每次 `before_provider_request` 都替换当前候选。只有成功完成、与请求锚点和 Assistant ID 可可靠关联的请求才追加观测；失败、中止、跨越其他 Assistant/System/压缩边界或关联冲突的候选不写入完成事实。观测不保存完整 Provider Payload、请求头、凭证或普通对话消息。

## Pi 原生状态与 Native fallback

`replayBranchState` 沿选定分支重放 Pi 原生 System Message 与压缩检查点。原生状态用于验证 `native` 观测、逐分区验证 Composition、提供历史分析 fallback、支持 Vanilla 所需版本元数据，以及内部契约测试和上下文投影。

原生 System Message、`sections` 和 `toolsAdded/toolsRemoved` 不代表 Provider 请求。因此 Viewer 不把原始 System Message 按其 JSONL 位置重新插回时间线，也不把 Native fallback 标成 Request State。

对每个 Assistant 请求，System Prompt 与 Tools 独立选择展示值：

1. 可靠的 `value`、`native` 或可独立解析的 `reference` 请求观测；
2. 否则使用该 Assistant 位置对应的 Pi 持久化状态，并标记为 `native-fallback`；
3. 两者都不存在时为 Unknown。

该选择是字段级的：Prompt 可以是 Request State，而 Tools 同时是 Native fallback，反之亦然。明确空指令列表、空工具列表和空提示词都是可靠 Request State，不触发 fallback。坏引用和 `unknown` 不借用更早 request observation。

时间线仍只有一组 Prompt/Tools 槽位。有 Request State 时显示 `System Prompt` / `Tool Definitions`，不额外显示对应 Native；只有 fallback 时显示 `Pi Native Prompt` / `Pi Native Tool Definitions`。Inspector 对 fallback 显示固定提示，说明它来自 Pi 持久化状态并可能与实际发送给 Provider 的内容不同。Fallback 的 Raw 指向对应原生记录；请求观测的 Raw 指向补充观测记录。

## Composition

System/Developer 指令片段保持实际顺序与角色。对于可靠 Request State，Composition 将原生命名分区逐项与实际指令做唯一、边界对齐、非重叠的精确匹配；角色从 `system` 变为 `developer` 不影响匹配。无法验证的实际请求文本保持为原始指令片段，不能为了分区展示而丢失或改写。

Native fallback 的 Composition 直接使用重放后的 Pi 原生状态结构，但其 fallback 提示始终可见，因此不会被解释为已经观测到的 Provider 请求。

## 历史 Diff

Prompt 与 Tools 分别维护历史 baseline。Baseline 只从紧邻的前一份连续同证据类型状态继承：Request observation 可以和前一个 Request observation 比较，Native fallback 可以和前一个 Native fallback 比较；两类来源之间不做历史 Diff。来源切换或中间字段真正 Unknown 时重新建立 baseline，不能跨过断点回找更早同类型状态。

Prompt 的 Vanilla 仍是独立版本化参考，因此没有历史 baseline 时仍可用于参考比较；它不用于补写 Unknown，也不算历史 Diff。Tool Definitions 没有 Vanilla baseline，只有存在连续同证据 `previousTools` 时才显示 `Diff` 标签。

Tool Definitions Diff 按工具名比较 API 声明，区分新增、删除和声明变化；注册来源元数据不属于工具声明 Diff。连续相同 Prompt/Tools 不重复生成时间线状态事件。

## 工具来源与工具调用

请求观测通过 `pi.getAllTools()` 将实际观测工具名称映射到 Pi 提供的注册来源。可靠 Request Tool Definitions 与工具调用详情可以使用对应请求可确认的 Provider 声明和来源。

Native fallback Tool Definitions 可以展示 Pi 原生工具声明，但不继承请求观测来源，也不把 fallback schema 注入 Tool Call/Tool Result 详情。这样旧会话仍可分析原生工具状态，同时不会把未观测的 Pi schema 冒充为实际 Provider schema。

## 上下文投影

完整上下文投影只由本地服务调用 Pi 原生 `buildSessionProjection` 生成；离线导入不猜测该投影。上下文投影回答“持久化会话记录如何形成 Pi 上下文”，不等同于 Provider 请求观测。`context_edit` 只关联其明确 `targetId`；其他未进入上下文的条目按自身投影原因标记，不额外归因给该 edit。

## 验证

`tests/pi-live-roundtrip.test.ts` 运行真实 Pi CLI 与本地模拟 Provider，检查原生重放、补充观测和请求投影。会话解析与浏览器测试覆盖字段级 Native fallback、明确空值、坏引用、Composition、连续同证据 Diff、Tool Definitions 条件式 Diff、Raw 证据和工具调用 schema 边界。

`tests/pi-context-projection-contract.test.ts` 对照 Pi 原生投影验证持久化上下文语义；`npm run check:sessions` 检查 transcript 重放和真实会话；`npm run verify` 执行静态检查、高危依赖漏洞审计、单元与契约测试、真实 CLI 测试、正式构建、发布包检查和桌面浏览器端到端测试。
