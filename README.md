# AGY 监测面板 (`agy-telemetry-monitor` v2.6.0)

> **官方合规与零封号风险声明**：本插件**严格遵守 Google Antigravity (AGY) 官方协议、服务条款与插件规范，无任何违背官方规则的操作，不存在封号风险**。所有监测均基于本地只读文件与官方标准扩展接口实现，**零客户端修改、零配置篡改、零 DLL 注入、零内存补丁、零 TLS/MITM 流量劫持、零账号凭证读取或外部遥测上传**。详见 [合规性与安全设计](./docs/COMPLIANCE_AND_SECURITY.md)。

面向 Google Antigravity (AGY) 的**官方合规本地只读监测与免 TUN 代理助手插件**。聚焦提供 AGY 原生之外的量化分析、客户端主题原生同步、实时 AI 调用流、本地进程只读监视，以及零客户端修改的**免 TUN 代理助手**。

---

## 安全合规承诺（无封号风险保障）

- **100% 官方扩展点运行**：仅通过 `plugin.json`、`mcp_config.json`、只读被动 `hooks.json`、`sidecars`（`sidecar_sdk`）和 `skills` 运行，不触碰任何非公开或侵入式接口。
- **绝不修改客户端或核心配置**：不修改 Antigravity 安装目录、ASAR 资源包、内置插件及 `~/.gemini/config/config.json`；所有插件数据隔离保存在官方分配的 `${PLUGIN_DATA}` 目录。
- **绝不拦截或篡改 AI 调用**：`hooks.json` **未注册 `PreToolUse`**，仅作被动生命周期记录；`Stop` 恒返回放行。
- **免 TUN 模式纯标准机制**：仅基于 Windows/POSIX 标准代理环境变量（`HKCU:\Environment` / Shell）与官方 Electron 启动参数（`--proxy-server` / `--proxy-bypass-list`），绝不使用 DLL 注入或本地根证书解密，并强制在 `NO_PROXY` 中保留 `localhost,127.0.0.1,::1` 保护本地通信。
- **100% 本地闭环**：零外部 npm 依赖、零外部 CDN 请求、零数据外传。

---

## v2.6.0 核心特性

1. **Token 消耗与趋势分析**：统计多会话/单会话输入输出 Token、均次消耗与每日堆叠趋势图，支持一键导出中文表头 CSV / JSON 报表。
2. **近期调用频次与限流监测**：统计近 5 小时 / 今日 / 本月真实请求次数、5 小时调用速率与每日预计请求数，捕捉本地 `429` / `RESOURCE_EXHAUSTED` / `MAX_TOKEN_BUDGET_EXCEEDED` 告警。
3. **官方 API 模型参考费用（只读）**：严格按各模型对应官方 API 公开定价（Gemini 4 Hydrogen/Neon/Carbon/Argon、Gemini 3.8/3.1/2.5、Claude Opus/Sonnet 5.5 等）估算参考费用（支持美元 / 人民币切换），明确标注非官方账单。
4. **84 天与 7×2h 靛紫活动热力图**：总览内置 MailPulse 风格 `7 × 2h` 活跃时段矩阵（含峰值时间高亮胶囊与维度切换），热力图专页提供 84 天日历与 `7 × 24` 全时段矩阵。
5. **实时 AI 调用流与本地进程监视器**：
   - 实时查看最近 AI 模型调用流（支持模型筛选、关键词检索与 `PreInvocation` 进行中状态指示）。
   - 只读展示允许列表内的本地相关进程（`antigravity`、`language_server`、`node`、`python`、`git`、`mcp`）内存/CPU 与插件自检健康度。
6. **合规免 TUN 代理助手（一键开关 + 注册表回读校验）**：
   - 使用原子 `HKCU:\Environment` 注册表写入 + 单次 `WM_SETTINGCHANGE` 广播与强制回读校验，彻底修复 `HTTPS_PROXY` 写入超时缺失问题。
   - 自动只读探测系统代理（WinINET / `scutil`）、用户级环境变量完整度与本机 `127.0.0.1` 常见代理端口，并提供一键 TCP 连通性与 Google API `HTTP CONNECT` 隧道验证。
   - **强制回环保护与重启提示**：自动确保 `NO_PROXY` 包含 `localhost,127.0.0.1,::1`，并在 Electron 单实例未完全重启时显示明确退出重开横幅。
   - **零客户端修改的免 TUN 方案**：自动生成并支持复制/下载独立启动脚本（`launch-agy-proxy.bat`、`launch-agy-proxy.ps1`、`apply-user-env.ps1`、`clear-user-env.ps1`、`agy-proxy-env.sh`），**绝不做 DLL 注入或 MITM TLS 流量劫持**。
7. **Crisp Light Bento 工作台 & 自定义主题/主题色**：采用冷灰白画布 `#F6F7F9` 搭配纯白卡片 `#FFFFFF`（`border-[#EAECEF]`、零嵌套虚线分割 `#E5E7EB`、`#F2F4F7` 内嵌洞察条）、4 枚彩色语义图标方块、品牌靛蓝 `#635BFF` / `#ECEBFE` 离散微块进度条；默认通过 `/preload.js` 原生跟随 AGY 客户端深/浅色主题，并支持侧边栏随时切换 **跟随 / 浅色 / 暖纸 / 深色** 四种界面主题及自定义强调色（含热力图与微块实时联动及本地持久化）。

---

## 快速开始

### 作为独立项目或全局插件启用

- **全局安装（推荐，所有 AGY 项目自动生效）**：运行下方安装脚本将插件部署至 `~/.gemini/config/plugins/agy-telemetry-monitor`。
- **单项目挂载**：可在任意需要使用的工作区 `.agents/plugins.json` 中指向 `E:/agy-telemetry-monitor`（或直接打开本独立项目目录）。

### 安装到全局插件目录

Windows (PowerShell):

```powershell
cd E:\agy-telemetry-monitor
.\scripts\install-global.ps1
```

macOS / Linux:

```bash
bash ./scripts/install-global.sh
```

### 独立预览、校验与发布打包

```powershell
npm test       # 运行 8 个测试文件共 23 条测试用例（含真实 PowerShell AST 检查）
npm run smoke  # 只读扫描本机 transcript 与进程
npm run preview # 本地独立预览 http://127.0.0.1:4189/
npm run package # 生成纯净发布压缩包至 dist/ 并计算 SHA256
```

---

## 文档索引

- [项目交接文档](./docs/HANDOFF.md)
- [系统架构设计](./docs/ARCHITECTURE.md)
- [合规性与安全设计](./docs/COMPLIANCE_AND_SECURITY.md)
- [数据模型与接口契约](./docs/DATA_MODEL.md)
