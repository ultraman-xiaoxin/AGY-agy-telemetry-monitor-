# 合规性与安全设计 (`COMPLIANCE_AND_SECURITY.md` · v2.4.0)

> **核心合规结论**：本插件**没有违背 Google Antigravity (AGY) 的任何官方协议与规则，不存在封号风险**。

本插件严格遵循“**严守官方协议、零客户端修改、零违规注入、零封号风险**”的工程原则，所有监测与辅助功能均只使用 Google Antigravity 官方插件扩展接口与操作系统标准机制，所有源码与生成的外部脚本 100% 明文可审计。

---

## 0. 为什么没有违背官方协议、没有封号风险？

1. **完全运行在官方授权的插件沙盒与扩展点内**：仅使用官方 `plugin.json`、`mcp_config.json`、`hooks.json`、`sidecar.json`（`sidecar_sdk`）与 `SKILL.md`。
2. **零客户端侵入与零防篡改破坏**：不修改 Antigravity 客户端二进制文件、`resources/app.asar`、内置插件，也不修改用户全局 `~/.gemini/config/config.json`，不触发客户端完整性校验或异常运行环境风控。
3. **零账号与认证协议干预**：不伪造客户端指纹、不读取/重放 OAuth Token 或 Cookie、不绕过官方限流/配额检查、不自动化刷量或篡改模型请求头。
4. **本地只读监测、零网络劫持**：Token 与费用分析仅只读解析本机磁盘上的官方 `transcript.jsonl` 日志；参考费用严格基于官方 API 公开定价作本地估算并明示非官方账单；无任何外部服务器通信或遥测上传。

---

## 1. 关于“代理模式下免 TUN 使用”的合规方案对比

| 方案 | 技术机制 | 合规与封号风险 | 本插件决策 |
| :--- | :--- | :--- | :--- |
| **DLL Hook / 套接字拦截 / 客户端打补丁** | 向 AGY 安装目录写入 DLL、修改 ASAR 或挂钩系统网络函数 | **违规 / 高风险**：修改客户端文件与运行期内存注入，违反官方服务条款 | ❌ **绝对禁止** |
| **本地 TLS MITM 代理 / 根证书劫持** | 中间人解密 AGY 专有通信协议 | **违规 / 高风险**：篡改官方安全通信链路 | ❌ **绝对禁止** |
| **标准代理环境变量 + 官方 Electron CLI 参数 + 外部独立启动器** | 仅只读探测本机 `127.0.0.1` 代理端口与 `HKCU:\Environment` 状态，通过标准 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `GRPC_PROXY_EXP` / `NO_PROXY` / `NODE_USE_ENV_PROXY=1` 与 `--proxy-server` / `--proxy-bypass-list` 启动 AGY；`verifyProxyTunnel` 仅做标准 `HTTP CONNECT` 握手验证后立即断开 | **100% 合规**：零客户端修改、零二进制篡改、零协议解密、完整可审计 | ✅ **正式采用** |

> 补充说明：若用户本地部分底层二进制完全忽略操作系统环境变量，本插件会在界面中如实提示可改用操作系统级网络规则工具（如 Proxifier）或代理软件自带的 TUN 模式，绝不通过越权手段绕过。

---

## 2. 完整安全红线矩阵

| 检查项 | 实施细节 | 状态 |
| :--- | :--- | :--- |
| **修改 AGY 客户端文件** | 不修改任何 AGY 二进制、ASAR、内置插件或全局 `config.json` | ✅ 零修改 |
| **拦截工具执行权限** | `hooks.json` **不含 `PreToolUse`**；`Stop` 恒返回 `{"decision":"stop"}` | ✅ 零拦截 |
| **本地回环通信保护** | `normalizeBypassList()` 强制在 `NO_PROXY` 中保留 `localhost,127.0.0.1,::1`，防止阻断 `LanguageServerService` 与 Sidecar | ✅ 防断连 |
| **启动脚本参数防注入** | 对用户填入的主机、端口、绕过域名与可执行文件路径执行严格白名单清洗，拒绝引号与 shell 元字符 | ✅ 防注入 |
| **下载路径防穿越** | `/api/proxy/download` 仅允许 `ALLOWED_SCRIPT_NAMES` 白名单内的 5 个脚本名 | ✅ 防穿越 |
| **越权读取其他进程信息** | `process-monitor.mjs` 仅读取允许列表进程名/PID/内存/CPU，不读命令行与其他进程环境变量 | ✅ 最小权限 |
| **外部依赖与数据外传** | 零外部 npm 依赖、零外部 CDN 请求、零遥测数据上传 | ✅ 100% 本地 |
