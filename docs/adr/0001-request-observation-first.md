# 请求观测是 Request State 的唯一事实来源

Viewer 的目标之一是回答“Viewer 在 `before_provider_request` Hook 位置实际看到了哪些 System/Developer 指令和工具声明”。因此只有可靠请求观测才能形成 Request State。Pi 原生 JSONL 中的 System Message、命名分区与工具声明属于持久化运行时事实，不等价于 Provider 请求，也不能因为缺少观测就升级成请求事实。

为了保留历史会话分析能力，Viewer 对 System Prompt 与工具声明按字段选择当前展示值：可靠的 `value`、`native` 或可独立解析的 `reference` 请求观测优先；缺少观测、`unknown` 或坏引用时，若对应 Assistant 位置存在 Pi 持久化状态，则展示明确标识的 `native-fallback`；两者都不存在才是 Unknown。Native fallback 与 Request State 互斥展示，不并排呈现；明确空字符串和空工具列表属于可靠 Request State，优先于原生非空值。

时间线继续使用原有 `system-prompt` 与 `tool-definitions` 事件类型，并固定投影到对应请求的 Prompt/Tools 槽位。有可靠观测时标题为 `System Prompt` / `Tool Definitions`；只有 Native fallback 时标题为 `Pi Native Prompt` / `Pi Native Tool Definitions`，Inspector 明确说明它来自 Pi 持久化状态、可能与实际 Provider 请求不同。Pi 原始 System Message 不按 JSONL 位置重新插回普通时间线。Fallback 的 Raw 保留对应原生记录语义；请求观测事件的 Raw 仍指向补充观测记录。

请求观测中的 `native` 表示捕获时已经严格确认该字段与对应原生状态一致，因此仍属于可靠 Request State；`reference` 只引用同分支更早且可独立解析的 `value` 或 `native`。坏引用、未来引用、跨分支引用或 `unknown` 不借用更早 request observation，而是按当前请求位置独立决定是否能使用 Native fallback。

Prompt 与 Tool Definitions 的历史 Diff 只沿连续、同证据类型的状态建立 baseline。Request observation 与 Native fallback 相互切换时不跨边界比较；中间字段 Unknown 且没有 fallback 时同样中断 baseline。Prompt 的 Vanilla 是独立版本化参考，不属于历史 baseline。Tool Definitions 只有存在连续同证据 baseline 时才显示 Diff 标签，并按工具名区分新增、删除和声明变化。

工具调用详情仍只使用对应 Assistant 请求中可确认的实际 Provider 工具声明和注册来源。Native fallback 工具声明用于 Tool Definitions 的历史分析，不会被静默注入工具调用详情，从而避免把 Pi 原生 schema 误认为实际 Provider schema。

补充观测只保存分析所需的指令片段、单个 Provider 工具声明和来源元数据，不保存完整 Payload、请求头、凭证或普通对话消息。Hook 之后仍可能有其他扩展修改 Payload，因此 Request State 只代表 Viewer 实际看到的请求形态。原始会话记录不被改写。

实现细节见 [请求观测与原生证据](../design/request-observation-first.md)。
