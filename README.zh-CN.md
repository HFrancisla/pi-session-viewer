# Pi Session Viewer（Pi 会话分析）

[English](README.md) | [简体中文](README.zh-CN.md)

面向 [Pi](https://github.com/earendil-works/pi) 会话的本地只读桌面分析面板。用于查看多轮时间轴、工具调用因果关系，以及 Viewer 在 `before_provider_request` 位置观测到的 System/Developer 指令和 Provider 工具声明。

![Pi Session Viewer 预览图](https://raw.githubusercontent.com/hfrancisla/pi-session-viewer/main/assets/gallery-preview.webp)

## 安装

需要 Node.js 26 或更高版本，以及 Pi 1.7.0。由于 Vanilla Prompt 基线依赖 Pi 当前的内部 Prompt Builder 布局，因此 Pi peer 有意固定到该版本。

```bash
pi install npm:@hfrancisla/pi-session-viewer
```

重启 Pi 或执行 `/reload`。之后扩展会在后续请求中记录 Viewer 所需的请求观测。

## 使用方法

```text
/session-viewer       # 启动面板（等同于 on）
/session-viewer on    # 启动面板，并在编辑器上方显示访问地址
/session-viewer hide  # 仅隐藏地址，不停止面板
/session-viewer show  # 重新显示地址
/session-viewer off   # 关闭面板；请求观测仍继续
```

启动后会尝试用默认浏览器打开本地面板，并在 Pi 编辑器上方保留带访问令牌的地址作为兜底。执行 `/new`、`/resume` 或 `/fork` 后，需要重新运行 `/session-viewer on`。

Viewer 直接读取 Pi 本地当前格式的会话，也支持在浏览器中导入当前格式的 `.jsonl` 文件；不迁移历史会话格式。界面仅面向宽度不小于 1024px 的桌面浏览器。

## 核心特性

- **时间轴与调用因果链**：展示用户轮次、Thinking、工具调用/结果及可视化因果导轨。
- **请求状态与 Native fallback**：优先展示请求时真实观测到的 System Prompt 与 Tool Definitions；某个字段缺少可靠请求证据时，可改为显示明确标识的 Pi Native fallback。
- **历史差异**：只比较连续状态，不跨 Request Observation / Native Fallback 证据边界；Prompt 还可与 Pi 生成的 Vanilla 参考比较。
- **多项目会话目录**：按项目工作目录归类，并自动处理路径重名。
- **本地 JSONL 导入**：直接在浏览器中打开当前格式的 Pi 会话文件。

## 安全与数据边界

- **仅本地、只读**：只监听 `127.0.0.1`，每次启动使用独立 Bearer Token。Web UI 不能修改会话或执行命令；无云同步、无遥测、无远程访问。
- **最小补充数据**：对可可靠关联的已完成 Assistant 请求，只保存 Viewer 分析所需的 System/Developer 指令片段、工具声明和工具注册来源；失败或中止请求不会作为已完成观测落盘。
- **证据边界**：请求观测只代表 Viewer 在自身 `before_provider_request` Hook 位置看到的 Payload；后续扩展仍可能继续修改。Pi 持久化的 System Message/工具声明只会作为 Native fallback 展示，不会被当成已观测到的 Provider 请求事实。
- **不保存完整请求**：不保存请求头、凭证、普通对话消息或整份 Provider Payload。离线导入始终留在本地；JSONL 会话由 Pi 管理，Viewer 缓存仅驻留内存。

`npm run check:sessions` 可对照 Pi 投影检查原生状态重放，并报告解析或 Unknown 状态诊断；不会修改原始会话文件。

## 许可证

项目源码采用 MIT 许可证。发布产物还包含第三方组件，其许可证文本随 `THIRD_PARTY_LICENSES.md` 和生成的 `dist/web/licenses.md` 一并分发。
