# 系统架构设计 (`ARCHITECTURE.md` · v2.3.1)

## 1. 聚焦原则与设计边界

自 v2.0.0 起，插件移除了与 AGY 原生重叠的功能（上下文窗口/缓存监控、`update_steps`/`update_focus` 任务进度、`invoke_subagent`/Swarm 视图），将架构聚焦在**跨会话 Token 趋势、近期调用频次与限流检测、官方 API 模型参考费用、翡翠绿活动热力图、实时 AI 调用流与只读进程监控、以及合规免 TUN 代理助手**六大能力上。

```mermaid
flowchart LR
    subgraph AGY["Antigravity 官方宿主"]
        Brain["brain/<convId>/.system_generated/logs/transcript.jsonl"]
        ConvSvc["ConversationService (可选只读元数据)"]
        HookBus["被动 Hook (SessionStart/PreInvocation/PostInvocation/PostToolUse/Stop)"]
        HostTheme["/preload.js + :root 主题变量"]
        AuxPane["Sidecar Aux Pane (sandboxed iframe)"]
        AgentChat["Agent 对话 + MCP Client"]
    end

    subgraph Plugin["agy-telemetry-monitor v2.3.1"]
        Collector["hooks/collector.mjs"]
        PluginData["${PLUGIN_DATA} (config.json / hooks_events.jsonl / proxy-launchers/)"]
        ProcMon["core/process-monitor.mjs (允许列表 OS 进程 + 脱敏代理环境)"]
        ProxyAst["core/proxy-assistant.mjs (HKCU 环境变量 + CONNECT 隧道 + 启动器)"]
        Core["core/ (paths, transcript-parser, pricing, hooks-store, aggregator)"]
        SidecarSrv["sidecars/telemetry_panel/main.mjs (100% 同步路由)"]
        McpSrv["mcp/server.mjs"]
    end

    Brain -->|只读增量缓存| Core
    ConvSvc -.->|1.5s 超时静默降级| Core
    HookBus -->|stdin JSON| Collector
    Collector -->|追加写入| PluginData
    PluginData -->|配置/事件| Core
    ProcMon -->|5s 缓存| Core
    ProxyAst -->|后台探测与校验| SidecarSrv
    Core --> SidecarSrv
    Core --> McpSrv
    HostTheme --> AuxPane
    SidecarSrv <-->|/api/telemetry /api/proxy/* /api/export| AuxPane
    McpSrv <-->|Stdio JSON-RPC 2.0| AgentChat
```

---

## 2. Sidecar 同步路由契约与前端沙盒约束

1. **100% 同步路由契约**：AGY 内置 `sidecar_sdk` 同步调用 `app.page` 与 `app.api` 处理器并直接序列化返回值。因此 `sidecars/telemetry_panel/main.mjs` 中所有 HTTP 路由处理器均为严格同步函数；耗时操作（OS 进程采集、本地端口扫描、`HKCU:\Environment` 写入、HTTP `CONNECT` 隧道探测）均在后台异步执行，并通过内存缓存或 `jobId`/`testId` 轮询接口返回结果。
2. **经典 IIFE 脚本模式**：AGY 侧边栏沙盒 iframe 会拦截 `<script type="module">`，因此 `index.html` 固定使用 `<script src="/app.js"></script>` 配合 `app.js` 内的 `'use strict'` IIFE；鉴权接口请求统一通过 `window.sidecar?.fetch` 发起。

---

## 3. 客户端主题原生同步与 Apple 风格视觉系统

1. `index.html` 在样式表之前加载 `<script src="/preload.js"></script>`（AGY 运行时由宿主注入；独立预览时由 `StandaloneSidecarApp` 提供空 stub）。
2. `styles.css` 将背景、磨砂玻璃顶栏、卡片、次级面板、文字、边框、主色、错误色及字体映射到宿主 CSS 变量（`--background`, `--card`, `--muted`, `--foreground`, `--muted-foreground`, `--border`, `--card-border`, `--primary`, `--error`, `--font-family`, `--editor-font-family`）。
3. `app.js` 的 `syncScheme()` 计算 `var(--background)` 相对亮度并设置 `:root[data-theme="dark" | "light"]`，同时通过 `MutationObserver` 监听 `<html style="...">` 变化，实现无缝跟随 AGY 深/浅色切换。
4. 84 天与 7×24 活动热力图采用**翡翠绿 5 档色阶**（浅色 `#bbf7d0`→`#15803d`，深色 `#0e4429`→`#39d353`），搭配 Apple HIG 圆角卡片（`18px`）、分段胶囊控制器与 iOS 绿色开关。

---

## 4. 核心模块划分

- `core/paths.mjs`：安全定位 `<appData>/brain/` 与 `${PLUGIN_DATA}`（含多路径回退）。
- `core/transcript-parser.mjs`：基于 `(mtimeMs, size)` 缓存增量解析 `PLANNER_RESPONSE` Token、工具调用摘要与真实限流错误。
- `core/pricing.mjs`：基于官方 API 公开定价的只读模型目录（`OFFICIAL_MODEL_PRICING`）、参考费用计算与 `config.json` 原子读写。
- `core/hooks-store.mjs`：被动 Hook 生命周期记录与 5 MiB 自动截断轮转。
- `core/process-monitor.mjs`：异步只读 OS 允许列表进程采样（Windows 使用 `powershell.exe Get-Process` 规避 `tasklist` WMI 卡死，5 秒缓存）与脱敏代理环境变量诊断。
- `core/proxy-assistant.mjs`：合规免 TUN 代理助手（系统代理与 `HKCU:\Environment` 只读检测、`127.0.0.1` 端口探测、TCP 与 Google API `HTTP CONNECT` 隧道校验、`NO_PROXY` 回环防冲突校验、UTF-16LE `-EncodedCommand` 原子写入与回读校验、5 套外部可审计启动脚本生成）。
- `core/aggregator.mjs`：同步 `buildTelemetrySnapshotSync` 与异步包装器 `buildTelemetrySnapshot`，聚合 KPI、每日趋势、实时调用流、调用频次与限流记录、热力图洞察及模型费用分布。
