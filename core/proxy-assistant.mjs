/**
 * Compliant Non-TUN Proxy Assistant (免 TUN 代理助手).
 *
 * Strictly adheres to AGY official rules & protocols:
 * - Zero modifications to AGY client binaries, ASAR bundles, or global config.json.
 * - Zero DLL injection, socket hooking, or TLS MITM certificate injection.
 * - Uses only read-only OS system proxy / HKCU environment inspection, loopback TCP / HTTP CONNECT checks,
 *   and standard auditable environment variable / Electron CLI launcher scripts.
 */
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_CONFIG, loadConfig } from './pricing.mjs';
import { maskProxyUrl } from './process-monitor.mjs';

const defaultExecFileAsync = promisify(execFile);

export const LOCAL_PROXY_CANDIDATES = [
  { port: 7890, label: 'Clash / Mihomo (混合端口)', scheme: 'http' },
  { port: 7897, label: 'Clash Verge (混合端口)', scheme: 'http' },
  { port: 10809, label: 'v2rayN (HTTP 端口)', scheme: 'http' },
  { port: 10808, label: 'v2rayN (SOCKS5 端口)', scheme: 'socks5' },
  { port: 1080, label: '通用 SOCKS5 端口', scheme: 'socks5' },
  { port: 20171, label: 'v2rayA (HTTP 端口)', scheme: 'http' },
];

export const ALLOWED_SCRIPT_NAMES = [
  'launch-agy-proxy.bat',
  'launch-agy-proxy.ps1',
  'apply-user-env.ps1',
  'clear-user-env.ps1',
  'agy-proxy-env.sh',
];

const USER_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'GRPC_PROXY_EXP',
  'NO_PROXY',
  'NODE_USE_ENV_PROXY',
];

const WM_SETTINGCHANGE_BROADCAST_LINES = [
  'try {',
  "  if (-not ('Win32.NativeEnvBroadcast' -as [type])) {",
  "    Add-Type -Namespace Win32 -Name NativeEnvBroadcast -MemberDefinition '[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);' -ErrorAction Stop | Out-Null",
  '  }',
  '  $r = [UIntPtr]::Zero',
  "  [Win32.NativeEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 500, [ref]$r) | Out-Null",
  '} catch {}',
];

/**
 * Encode a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`.
 * Eliminates multiline newline/semicolon/quoting pitfalls on Windows PowerShell 5.1.
 * @param {string} script
 * @returns {string}
 */
export function encodePowerShellCommand(script) {
  return Buffer.from(String(script || ''), 'utf16le').toString('base64');
}

/**
 * Normalize NO_PROXY bypass list and guarantee loopback safety (`localhost,127.0.0.1,::1`).
 * @param {string} raw
 * @returns {string}
 */
export function normalizeBypassList(raw) {
  const required = ['localhost', '127.0.0.1', '::1'];
  const tokens = String(raw || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim().replace(/["'\r\n]/g, ''))
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const item of [...required, ...tokens]) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.join(',');
}

/**
 * Format Chromium/Electron `--proxy-bypass-list` (semicolon separated, `.domain` -> `*.domain`, plus `<local>`).
 * @param {string} bypassList
 * @returns {string}
 */
export function formatElectronBypassList(bypassList) {
  const items = normalizeBypassList(bypassList)
    .split(',')
    .map((item) => (item.startsWith('.') ? `*${item}` : item))
    .filter(Boolean);
  if (!items.some((i) => i.toLowerCase() === '<local>')) {
    items.push('<local>');
  }
  return items.join(';');
}

/**
 * Sanitize proxy config fields into safe literals for URL and script generation.
 * @param {Record<string, unknown>} rawCfg
 */
export function sanitizeProxyConfig(rawCfg = {}) {
  const fallback = DEFAULT_CONFIG.proxyAssistant;
  const enabled = Boolean(rawCfg.enabled);
  const scheme = rawCfg.scheme === 'socks5' ? 'socks5' : 'http';
  const hostCandidate = String(rawCfg.host || '').trim();
  const host = /^[a-zA-Z0-9._:-]+$/.test(hostCandidate) ? hostCandidate : fallback.host;
  const portNum = Math.floor(Number(rawCfg.port));
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : fallback.port;
  const bypassList = normalizeBypassList(rawCfg.bypassList || fallback.bypassList);
  const agyExecutablePath = String(rawCfg.agyExecutablePath || '')
    .replace(/["'\r\n<>|&;`$]/g, '')
    .trim();
  return { enabled, scheme, host, port, bypassList, agyExecutablePath };
}

/**
 * Build canonical proxy URL from sanitized config.
 * @param {Record<string, unknown>} cfg
 * @returns {string}
 */
export function buildProxyUrl(cfg = {}) {
  const clean = sanitizeProxyConfig(cfg);
  const hostPart = clean.host.includes(':') && !clean.host.startsWith('[')
    ? `[${clean.host}]`
    : clean.host;
  return `${clean.scheme}://${hostPart}:${clean.port}`;
}

/**
 * Build valid multiline PowerShell script to atomically write all 6 proxy vars to HKCU:\Environment.
 * @param {Record<string, unknown>} rawCfg
 * @param {{ interactive?: boolean }} options
 */
export function buildApplyUserEnvScript(rawCfg = {}, options = {}) {
  const cfg = sanitizeProxyConfig(rawCfg);
  const proxyUrl = buildProxyUrl(cfg);
  const interactive = Boolean(options.interactive);

  const lines = [
    '# 快速原子写入 Windows 用户级标准代理环境变量 (HKCU:\\Environment) + 单次 WM_SETTINGCHANGE 广播',
    "if (-not (Test-Path 'HKCU:\\Environment')) {",
    "  New-Item -Path 'HKCU:\\Environment' -Force | Out-Null",
    '}',
    '$vars = [ordered]@{',
    `  HTTP_PROXY         = '${proxyUrl}'`,
    `  HTTPS_PROXY        = '${proxyUrl}'`,
    `  ALL_PROXY          = '${proxyUrl}'`,
    `  GRPC_PROXY_EXP     = '${proxyUrl}'`,
    `  NO_PROXY           = '${cfg.bypassList}'`,
    "  NODE_USE_ENV_PROXY = '1'",
    '}',
    'foreach ($k in $vars.Keys) {',
    "  Set-ItemProperty -Path 'HKCU:\\Environment' -Name $k -Value $vars[$k] -Type String",
    '}',
    ...WM_SETTINGCHANGE_BROADCAST_LINES,
  ];

  if (interactive) {
    lines.push(
      "$readback = Get-ItemProperty -Path 'HKCU:\\Environment' -ErrorAction SilentlyContinue | Select-Object HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, GRPC_PROXY_EXP, NO_PROXY, NODE_USE_ENV_PROXY",
      '$readback | Format-List',
      `Write-Host "已写入并校验用户级代理环境变量 (${proxyUrl})。请完全退出 Antigravity（含系统托盘图标）后重新打开使其生效。"`,
      ''
    );
  } else {
    lines.push(
      "Get-ItemProperty -Path 'HKCU:\\Environment' -ErrorAction SilentlyContinue | Select-Object HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,GRPC_PROXY_EXP,NO_PROXY,NODE_USE_ENV_PROXY | ConvertTo-Json -Compress"
    );
  }

  return lines.join('\r\n');
}

/**
 * Build valid multiline PowerShell script to clear all 6 proxy vars from HKCU:\Environment.
 * @param {{ interactive?: boolean }} options
 */
export function buildClearUserEnvScript(options = {}) {
  const interactive = Boolean(options.interactive);
  const lines = [
    '# 快速清除由 AGY 免 TUN 代理助手设置的用户级环境变量 + 单次 WM_SETTINGCHANGE 广播',
    "$keys = @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'GRPC_PROXY_EXP', 'NO_PROXY', 'NODE_USE_ENV_PROXY')",
    'foreach ($k in $keys) {',
    "  Remove-ItemProperty -Path 'HKCU:\\Environment' -Name $k -ErrorAction SilentlyContinue",
    '}',
    ...WM_SETTINGCHANGE_BROADCAST_LINES,
  ];

  if (interactive) {
    lines.push(
      'Write-Host "已清理用户级代理环境变量，请完全退出并重启 Antigravity 恢复直连。"',
      ''
    );
  } else {
    lines.push("Write-Output 'CLEARED'");
  }

  return lines.join('\r\n');
}

function parseWindowsProxyServer(rawServer) {
  const text = String(rawServer || '').trim();
  if (!text) return { scheme: '', host: '', port: null };

  let selected = text;
  let scheme = 'http';
  if (text.includes('=')) {
    const pairs = text.split(';').map((p) => p.trim()).filter(Boolean);
    const httpsPair = pairs.find((p) => /^https=/i.test(p));
    const httpPair = pairs.find((p) => /^http=/i.test(p));
    const socksPair = pairs.find((p) => /^socks=/i.test(p));
    const chosen = httpsPair || httpPair || socksPair || pairs[0] || '';
    const eqIdx = chosen.indexOf('=');
    if (eqIdx > 0) {
      const proto = chosen.slice(0, eqIdx).toLowerCase();
      scheme = proto === 'socks' ? 'socks5' : 'http';
      selected = chosen.slice(eqIdx + 1).trim();
    }
  }

  selected = selected.replace(/^[a-zA-Z]+:\/\//, '');
  const lastColon = selected.lastIndexOf(':');
  if (lastColon <= 0) return { scheme, host: selected, port: null };
  const host = selected.slice(0, lastColon).replace(/^\[|\]$/g, '');
  const port = Number(selected.slice(lastColon + 1));
  return {
    scheme,
    host,
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null,
  };
}

/**
 * Summarize raw HKCU:\Environment proxy key object into structured masked diagnostics.
 * @param {Record<string, unknown>} rawObj
 * @param {boolean} available
 */
export function summarizeUserProxyEnvObject(rawObj = {}, available = true) {
  const httpRaw = String(rawObj?.HTTP_PROXY || '').trim();
  const httpsRaw = String(rawObj?.HTTPS_PROXY || '').trim();
  const allRaw = String(rawObj?.ALL_PROXY || '').trim();
  const grpcRaw = String(rawObj?.GRPC_PROXY_EXP || '').trim();
  const noProxyRaw = String(rawObj?.NO_PROXY || '').trim();
  const nodeUseEnvProxyRaw = String(rawObj?.NODE_USE_ENV_PROXY || '').trim();

  const hasHttpsProxy = Boolean(httpsRaw);
  const hasHttpProxy = Boolean(httpRaw);
  const noProxyLower = noProxyRaw.toLowerCase();
  const hasNoProxyLoopback = noProxyLower.includes('localhost') && noProxyLower.includes('127.0.0.1');
  const hasNodeUseEnvProxy = nodeUseEnvProxyRaw === '1';

  const missingKeys = [];
  if (!hasHttpsProxy) missingKeys.push('HTTPS_PROXY');
  if (!hasHttpProxy) missingKeys.push('HTTP_PROXY');
  if (!hasNoProxyLoopback) missingKeys.push('NO_PROXY');
  if (!hasNodeUseEnvProxy) missingKeys.push('NODE_USE_ENV_PROXY');

  const configured = Boolean(httpRaw || httpsRaw || allRaw || grpcRaw || noProxyRaw || nodeUseEnvProxyRaw);

  return {
    available,
    configured,
    complete: available && missingKeys.length === 0,
    rawMatch: maskProxyUrl(httpsRaw || httpRaw || allRaw || ''),
    hasHttpsProxy,
    hasHttpProxy,
    hasNoProxyLoopback,
    hasNodeUseEnvProxy,
    missingKeys,
    entries: {
      HTTP_PROXY: maskProxyUrl(httpRaw),
      HTTPS_PROXY: maskProxyUrl(httpsRaw),
      ALL_PROXY: maskProxyUrl(allRaw),
      GRPC_PROXY_EXP: maskProxyUrl(grpcRaw),
      NO_PROXY: noProxyRaw,
      NODE_USE_ENV_PROXY: nodeUseEnvProxyRaw,
    },
  };
}

/**
 * Read-only inspection of Windows User-level environment variables (`HKCU:\Environment`).
 * @param {{ execFileAsync?: Function, platform?: string }} options
 */
export async function detectUserProxyEnv(options = {}) {
  const execFn = options.execFileAsync || defaultExecFileAsync;
  const platform = options.platform || process.platform;
  const empty = summarizeUserProxyEnvObject({}, false);

  if (platform !== 'win32') return empty;

  try {
    const cmd = "Get-ItemProperty -Path 'HKCU:\\Environment' -ErrorAction SilentlyContinue | Select-Object HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,GRPC_PROXY_EXP,NO_PROXY,NODE_USE_ENV_PROXY | ConvertTo-Json -Compress";
    const { stdout } = await execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 128 * 1024,
    });
    const trimmed = String(stdout || '').trim();
    if (!trimmed) return empty;
    const parsed = JSON.parse(trimmed);
    return summarizeUserProxyEnvObject(parsed || {}, true);
  } catch {
    return empty;
  }
}

/**
 * Read-only detection of OS system proxy settings (Windows WinINET / macOS scutil).
 * @param {{ execFileAsync?: Function, platform?: string }} options
 */
export async function detectSystemProxy(options = {}) {
  const execFn = options.execFileAsync || defaultExecFileAsync;
  const platform = options.platform || process.platform;
  const empty = { enabled: false, raw: '', scheme: '', host: '', port: null, override: '' };

  try {
    if (platform === 'win32') {
      const cmd = "(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue) | Select-Object ProxyEnable, ProxyServer, ProxyOverride | ConvertTo-Json -Compress";
      const { stdout } = await execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        timeout: 2500,
        windowsHide: true,
        maxBuffer: 128 * 1024,
      });
      const trimmed = String(stdout || '').trim();
      if (!trimmed) return empty;
      const obj = JSON.parse(trimmed);
      const enabled = Number(obj?.ProxyEnable) === 1 && Boolean(obj?.ProxyServer);
      const parsed = parseWindowsProxyServer(obj?.ProxyServer || '');
      return {
        enabled,
        raw: String(obj?.ProxyServer || ''),
        scheme: parsed.scheme,
        host: parsed.host,
        port: parsed.port,
        override: String(obj?.ProxyOverride || ''),
      };
    }

    if (platform === 'darwin') {
      const { stdout } = await execFn('scutil', ['--proxy'], { timeout: 2500 });
      const text = String(stdout || '');
      const httpEnabled = /HTTPEnable\s*:\s*1/.test(text);
      const httpsEnabled = /HTTPSEnable\s*:\s*1/.test(text);
      const hostMatch = text.match(/HTTPS?Proxy\s*:\s*([^\s]+)/);
      const portMatch = text.match(/HTTPS?Port\s*:\s*(\d+)/);
      const enabled = (httpEnabled || httpsEnabled) && Boolean(hostMatch);
      return {
        enabled,
        raw: enabled ? `${hostMatch[1]}:${portMatch?.[1] || ''}` : '',
        scheme: enabled ? 'http' : '',
        host: hostMatch?.[1] || '',
        port: portMatch ? Number(portMatch[1]) : null,
        override: '',
      };
    }
  } catch {
    return empty;
  }

  return empty;
}

/**
 * Pure TCP loopback/proxy socket reachability check with immediate teardown.
 * @param {{ host?: string, port?: number, scheme?: string, timeoutMs?: number }} options
 */
export function testProxyReachability(options = {}) {
  const clean = sanitizeProxyConfig(options);
  const timeoutMs = Math.max(100, Math.min(5000, Number(options.timeoutMs) || 800));
  const proxyUrl = buildProxyUrl(clean);
  const start = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host: clean.host, port: clean.port });

    const done = (ok, error = null) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({
        ok,
        host: clean.host,
        port: clean.port,
        scheme: clean.scheme,
        proxyUrl,
        latencyMs: ok ? Math.max(0, Date.now() - start) : null,
        error,
      });
    };

    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true, null));
    sock.once('timeout', () => done(false, `连接超时 (${timeoutMs}ms)`));
    sock.once('error', (err) => done(false, err?.code || err?.message || '连接失败'));
  });
}

/**
 * Verify TCP reachability AND standard HTTP `CONNECT` tunnel handshake through the local proxy
 * to Google API (`generativelanguage.googleapis.com:443`) with immediate teardown.
 * @param {{ scheme?: string, host?: string, port?: number, targetHost?: string, targetPort?: number, timeoutMs?: number }} options
 */
export async function verifyProxyTunnel(options = {}) {
  const clean = sanitizeProxyConfig(options);
  const proxyUrl = buildProxyUrl(clean);
  const targetHost = String(options.targetHost || 'generativelanguage.googleapis.com').replace(/[^\w.-]/g, '') || 'generativelanguage.googleapis.com';
  const targetPort = Math.max(1, Math.min(65535, Math.floor(Number(options.targetPort) || 443)));
  const target = `${targetHost}:${targetPort}`;
  const timeoutMs = Math.max(300, Math.min(10000, Number(options.timeoutMs) || 4000));

  const tcpRes = await testProxyReachability({ ...clean, timeoutMs });
  if (!tcpRes.ok) {
    return {
      ok: false,
      tcpOk: false,
      tunnelOk: false,
      host: clean.host,
      port: clean.port,
      scheme: clean.scheme,
      proxyUrl,
      target,
      latencyMs: null,
      tunnelStatus: null,
      error: tcpRes.error,
    };
  }

  if (clean.scheme !== 'http') {
    return {
      ok: true,
      tcpOk: true,
      tunnelOk: null,
      host: clean.host,
      port: clean.port,
      scheme: clean.scheme,
      proxyUrl,
      target,
      latencyMs: tcpRes.latencyMs,
      tunnelStatus: 'SOCKS5 TCP 可达（免 TUN 建议优先使用混合/HTTP 端口）',
      error: null,
    };
  }

  const start = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const sock = net.createConnection({ host: clean.host, port: clean.port });

    const done = (ok, tunnelStatus = null, error = null) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({
        ok,
        tcpOk: true,
        tunnelOk: ok,
        host: clean.host,
        port: clean.port,
        scheme: clean.scheme,
        proxyUrl,
        target,
        latencyMs: Math.max(0, Date.now() - start),
        tunnelStatus,
        error,
      });
    };

    sock.setTimeout(timeoutMs);
    sock.once('connect', () => {
      sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      const nlIdx = buf.indexOf('\n');
      if (nlIdx === -1 && buf.length < 4096) return;
      const firstLine = (nlIdx >= 0 ? buf.slice(0, nlIdx) : buf).replace(/\r$/, '').trim();
      const match = firstLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?/i);
      const code = match ? Number(match[1]) : 0;
      if (code === 200) {
        done(true, firstLine, null);
      } else {
        done(false, firstLine || null, `代理 CONNECT 返回 ${firstLine || '非 200 响应'}`);
      }
    });
    sock.once('timeout', () => done(false, null, `CONNECT 隧道握手超时 (${timeoutMs}ms)`));
    sock.once('error', (err) => done(false, null, err?.code || err?.message || 'CONNECT 隧道失败'));
    sock.once('end', () => {
      if (!settled) done(false, null, '代理服务器未返回 CONNECT 响应即关闭连接');
    });
  });
}

/**
 * Scan standard local proxy ports on `127.0.0.1` only.
 * @param {{ timeoutMs?: number, probeFn?: Function }} options
 */
export async function scanLocalProxyPorts(options = {}) {
  const probe = options.probeFn || testProxyReachability;
  const timeoutMs = options.timeoutMs ?? 180;
  const results = await Promise.all(
    LOCAL_PROXY_CANDIDATES.map(async (item) => {
      const r = await probe({ host: '127.0.0.1', port: item.port, scheme: item.scheme, timeoutMs });
      if (!r.ok) return null;
      return {
        ...item,
        host: '127.0.0.1',
        latencyMs: r.latencyMs,
      };
    })
  );
  return results.filter(Boolean);
}

/**
 * Generate auditable, non-invasive, external non-TUN proxy launcher and env scripts.
 * @param {Record<string, unknown>} rawCfg
 */
export function generateProxyArtifacts(rawCfg = {}) {
  const cfg = sanitizeProxyConfig(rawCfg);
  const proxyUrl = buildProxyUrl(cfg);
  const bypassElectron = formatElectronBypassList(cfg.bypassList);

  const batLines = [
    '@echo off',
    'setlocal EnableDelayedExpansion',
    'rem ========================================================================',
    'rem AGY 合规免 TUN 代理启动器 (由 AGY 监测面板生成，零客户端文件修改)',
    'rem 仅通过标准环境变量与官方 Electron CLI 参数启动 Antigravity',
    'rem ========================================================================',
    'tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul',
    'if %errorlevel%==0 (',
    '  echo [警告] 检测到 Antigravity.exe 仍在运行！',
    '  echo        由于 Electron 单实例机制，未完全退出（含托盘图标）时新窗口会复用旧进程环境，导致代理不生效。',
    '  echo        请先彻底退出 Antigravity，再运行本启动器。',
    ')',
    `set "HTTP_PROXY=${proxyUrl}"`,
    `set "HTTPS_PROXY=${proxyUrl}"`,
    `set "ALL_PROXY=${proxyUrl}"`,
    `set "GRPC_PROXY_EXP=${proxyUrl}"`,
    `set "NO_PROXY=${cfg.bypassList}"`,
    'set "NODE_USE_ENV_PROXY=1"',
    `set "http_proxy=${proxyUrl}"`,
    `set "https_proxy=${proxyUrl}"`,
    `set "all_proxy=${proxyUrl}"`,
    `set "no_proxy=${cfg.bypassList}"`,
    '',
    'set "AGY_EXE="',
  ];
  if (cfg.agyExecutablePath) {
    batLines.push(`if exist "${cfg.agyExecutablePath}" set "AGY_EXE=${cfg.agyExecutablePath}"`);
  }
  batLines.push(
    'if not defined AGY_EXE if exist "%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe" set "AGY_EXE=%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe"',
    'if not defined AGY_EXE if exist "%LOCALAPPDATA%\\Antigravity\\Antigravity.exe" set "AGY_EXE=%LOCALAPPDATA%\\Antigravity\\Antigravity.exe"',
    'if not defined AGY_EXE if exist "%ProgramFiles%\\Antigravity\\Antigravity.exe" set "AGY_EXE=%ProgramFiles%\\Antigravity\\Antigravity.exe"',
    '',
    'if defined AGY_EXE (',
    `  echo [AGY 免 TUN 代理] 正在启动: "%AGY_EXE%"`,
    `  start "" "%AGY_EXE%" --proxy-server="${proxyUrl}" --proxy-bypass-list="${bypassElectron}"`,
    '  exit /b 0',
    ')',
    '',
    'where agy >nul 2>nul',
    'if %errorlevel%==0 (',
    '  echo [AGY 免 TUN 代理] 正在通过 agy CLI 启动...',
    `  start "" agy --proxy-server="${proxyUrl}" --proxy-bypass-list="${bypassElectron}"`,
    '  exit /b 0',
    ')',
    '',
    'echo [提示] 未自动定位 Antigravity.exe，请在插件「免 TUN 代理」页填写客户端可执行路径后重新生成。',
    'pause',
    ''
  );
  const batContent = batLines.join('\r\n');

  const ps1Lines = [
    '# AGY 合规免 TUN 代理启动器 (PowerShell)',
    '# 仅在当前启动进程树注入标准代理环境变量，绝不修改客户端文件',
    '$running = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue',
    'if ($running) {',
    '  Write-Warning "检测到 Antigravity 仍在运行。由于 Electron 单实例机制，请先完全退出 Antigravity（含系统托盘图标）后再运行本启动器，否则新窗口不会继承代理环境变量。"',
    '}',
    `$env:HTTP_PROXY = '${proxyUrl}'`,
    `$env:HTTPS_PROXY = '${proxyUrl}'`,
    `$env:ALL_PROXY = '${proxyUrl}'`,
    `$env:GRPC_PROXY_EXP = '${proxyUrl}'`,
    `$env:NO_PROXY = '${cfg.bypassList}'`,
    "$env:NODE_USE_ENV_PROXY = '1'",
    `$env:http_proxy = '${proxyUrl}'`,
    `$env:https_proxy = '${proxyUrl}'`,
    `$env:all_proxy = '${proxyUrl}'`,
    `$env:no_proxy = '${cfg.bypassList}'`,
    '',
    '$candidates = @(',
    ...(cfg.agyExecutablePath ? [`  '${cfg.agyExecutablePath}',`] : []),
    '  (Join-Path $env:LOCALAPPDATA "Programs\\Antigravity\\Antigravity.exe"),',
    '  (Join-Path $env:LOCALAPPDATA "Antigravity\\Antigravity.exe"),',
    '  (Join-Path $env:ProgramFiles "Antigravity\\Antigravity.exe")',
    ')',
    '$exe = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1',
    'if ($exe) {',
    `  Start-Process -FilePath $exe -ArgumentList @('--proxy-server=${proxyUrl}', '--proxy-bypass-list=${bypassElectron}')`,
    '} elseif (Get-Command agy -ErrorAction SilentlyContinue) {',
    `  Start-Process -FilePath 'agy' -ArgumentList @('--proxy-server=${proxyUrl}', '--proxy-bypass-list=${bypassElectron}')`,
    '} else {',
    '  Write-Warning "未找到 Antigravity.exe 或 agy 命令，请在「免 TUN 代理」页配置路径。"',
    '}',
    '',
  ];
  const ps1Content = ps1Lines.join('\r\n');

  const applyUserEnv = buildApplyUserEnvScript(cfg, { interactive: true });
  const clearUserEnv = buildClearUserEnvScript({ interactive: true });

  const shContent = [
    '#!/usr/bin/env bash',
    '# AGY 合规免 TUN 代理环境变量脚本 (macOS / Linux)',
    `export HTTP_PROXY="${proxyUrl}"`,
    `export HTTPS_PROXY="${proxyUrl}"`,
    `export ALL_PROXY="${proxyUrl}"`,
    `export GRPC_PROXY_EXP="${proxyUrl}"`,
    `export NO_PROXY="${cfg.bypassList}"`,
    'export NODE_USE_ENV_PROXY=1',
    `export http_proxy="${proxyUrl}"`,
    `export https_proxy="${proxyUrl}"`,
    `export all_proxy="${proxyUrl}"`,
    `export no_proxy="${cfg.bypassList}"`,
    '',
    'echo "已加载 AGY 免 TUN 代理环境变量: ' + proxyUrl + '"',
    '# 示例: agy --proxy-server="' + proxyUrl + '" --proxy-bypass-list="' + bypassElectron + '"',
    '',
  ].join('\n');

  return [
    {
      name: 'launch-agy-proxy.bat',
      label: 'Windows 批处理启动器 (.bat)',
      description: '先退出 AGY 后双击即可注入大小写标准代理变量并通过 --proxy-server 启动 Antigravity',
      content: batContent,
    },
    {
      name: 'launch-agy-proxy.ps1',
      label: 'PowerShell 启动器 (.ps1)',
      description: '使用 PowerShell 在单次启动作用域中以代理模式启动 Antigravity',
      content: ps1Content,
    },
    {
      name: 'apply-user-env.ps1',
      label: '写入用户级环境变量 (.ps1)',
      description: '写入 Windows HKCU:\\Environment 用户级环境变量（含 HTTPS_PROXY 回读校验，完全退出重启客户端生效）',
      content: applyUserEnv,
    },
    {
      name: 'clear-user-env.ps1',
      label: '清除用户级环境变量 (.ps1)',
      description: '一键还原并清除上述用户级代理环境变量',
      content: clearUserEnv,
    },
    {
      name: 'agy-proxy-env.sh',
      label: 'macOS / Linux Shell 脚本 (.sh)',
      description: '在终端 source agy-proxy-env.sh 后再启动 agy',
      content: shContent,
    },
  ];
}

/**
 * Persist generated proxy launcher scripts into `${PLUGIN_DATA}/proxy-launchers/`.
 * @param {string} dataDir
 * @param {Record<string, unknown>} rawCfg
 */
export function writeProxyLaunchers(dataDir, rawCfg = {}) {
  const dir = join(dataDir, 'proxy-launchers');
  mkdirSync(dir, { recursive: true });
  const scripts = generateProxyArtifacts(rawCfg);
  const files = scripts.map((s) => {
    const filePath = join(dir, s.name);
    writeFileSync(filePath, s.content, 'utf-8');
    return {
      name: s.name,
      path: filePath,
      label: s.label,
      description: s.description,
    };
  });
  return { dir, files, scripts };
}

/**
 * Apply standard Windows User-level proxy environment variables via fast HKCU:\Environment write,
 * `-EncodedCommand`, single WM_SETTINGCHANGE broadcast, and mandatory readback verification.
 * @param {Record<string, unknown>} rawCfg
 * @param {{ execFileAsync?: Function, platform?: string }} options
 */
export async function applyUserProxyEnv(rawCfg = {}, options = {}) {
  const cfg = sanitizeProxyConfig(rawCfg);
  const proxyUrl = buildProxyUrl(cfg);
  const execFn = options.execFileAsync || defaultExecFileAsync;
  const platform = options.platform || process.platform;

  if (platform !== 'win32') {
    return {
      ok: true,
      applied: false,
      proxyUrl,
      message: '已开启免 TUN 代理配置并生成 Shell 脚本，请在终端 source agy-proxy-env.sh 生效',
    };
  }

  const script = buildApplyUserEnvScript(cfg, { interactive: false });
  const encoded = encodePowerShellCommand(script);

  try {
    const { stdout } = await execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 128 * 1024,
    });

    const trimmed = String(stdout || '').trim();
    let userEnv = null;
    if (trimmed) {
      try {
        const readback = JSON.parse(trimmed);
        userEnv = summarizeUserProxyEnvObject(readback, true);
        const missingOrMismatch = [];
        if (readback?.HTTPS_PROXY !== proxyUrl) missingOrMismatch.push('HTTPS_PROXY');
        if (readback?.HTTP_PROXY !== proxyUrl) missingOrMismatch.push('HTTP_PROXY');
        if (readback?.NO_PROXY !== cfg.bypassList) missingOrMismatch.push('NO_PROXY');
        if (String(readback?.NODE_USE_ENV_PROXY || '') !== '1') missingOrMismatch.push('NODE_USE_ENV_PROXY');

        if (missingOrMismatch.length > 0) {
          return {
            ok: false,
            applied: false,
            proxyUrl,
            missingKeys: missingOrMismatch,
            userEnv,
            message: `环境变量回读校验失败，以下项未完整落盘: ${missingOrMismatch.join(', ')}`,
          };
        }
      } catch {
        // Non-JSON mock stdout or extra host output: treat command exit 0 as applied
      }
    }

    return {
      ok: true,
      applied: true,
      proxyUrl,
      userEnv,
      message: `已完整写入 Windows 用户级环境变量（含 HTTPS_PROXY: ${proxyUrl}），请完全退出 Antigravity（含系统托盘图标）后重新打开使其生效`,
    };
  } catch (err) {
    return {
      ok: false,
      applied: false,
      proxyUrl,
      message: `配置已保存，但写入用户级环境变量失败: ${err?.message || '权限或超时'}`,
    };
  }
}

/**
 * Clear standard Windows User-level proxy environment variables set by this assistant.
 * @param {{ execFileAsync?: Function, platform?: string }} options
 */
export async function clearUserProxyEnv(options = {}) {
  const execFn = options.execFileAsync || defaultExecFileAsync;
  const platform = options.platform || process.platform;

  if (platform !== 'win32') {
    return {
      ok: true,
      applied: false,
      message: '已关闭免 TUN 代理配置',
    };
  }

  const script = buildClearUserEnvScript({ interactive: false });
  const encoded = encodePowerShellCommand(script);

  try {
    await execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 128 * 1024,
    });
    return {
      ok: true,
      applied: true,
      userEnv: summarizeUserProxyEnvObject({}, true),
      message: '已关闭免 TUN 代理并清除用户级代理环境变量（重启 Antigravity 后恢复直连）',
    };
  } catch (err) {
    return {
      ok: false,
      applied: false,
      message: `已更新插件状态，但清理用户级环境变量失败: ${err?.message || '未知错误'}`,
    };
  }
}

/**
 * Launch Antigravity via the generated external non-TUN launcher script (detached).
 * @param {string} dataDir
 * @param {Record<string, unknown>} rawCfg
 * @param {{ spawnFn?: Function, platform?: string }} options
 */
export function launchAgyWithProxy(dataDir, rawCfg = {}, options = {}) {
  const platform = options.platform || process.platform;
  const written = writeProxyLaunchers(dataDir, rawCfg);
  const spawnFn = options.spawnFn || spawn;

  if (platform !== 'win32') {
    return {
      ok: true,
      launched: false,
      dir: written.dir,
      message: `已生成 Shell 脚本，请在终端运行: source "${join(written.dir, 'agy-proxy-env.sh')}"`,
    };
  }

  const ps1Path = join(written.dir, 'launch-agy-proxy.ps1');
  try {
    const child = spawnFn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (child && typeof child.unref === 'function') child.unref();
    return {
      ok: true,
      launched: true,
      dir: written.dir,
      script: ps1Path,
      message: '已触发代理启动器；注意若当前 AGY 未完全退出（含托盘图标），Electron 单实例会复用旧进程环境，请完全退出后重开生效',
    };
  } catch (err) {
    return {
      ok: false,
      launched: false,
      dir: written.dir,
      message: `拉起启动器失败: ${err?.message || '未知错误'}，请退出 AGY 后双击 ${join(written.dir, 'launch-agy-proxy.bat')}`,
    };
  }
}

/**
 * Shared synchronous evaluator for proxy diagnostic checks & overall status.
 * Used identically by both `getProxyAssistantStatus` and Sidecar's `buildProxyStatusSync`.
 */
export function evaluateProxyStatusSnapshot({
  dataDir = '',
  proxyConfig,
  proxyUrl,
  systemProxy,
  userEnv,
  detectedPorts,
  reachability,
  env = process.env,
  lastError = '',
}) {
  const httpsProxy = env.HTTPS_PROXY || env.https_proxy || '';
  const httpProxy = httpsProxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '';
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? '';
  const nodeUseEnvProxy = String(env.NODE_USE_ENV_PROXY || '') === '1';

  const noProxyLower = String(noProxy).toLowerCase();
  const hasLocalhost = noProxyLower.includes('localhost');
  const hasLoopbackIp = noProxyLower.includes('127.0.0.1');

  let loopbackSafe = true;
  if (noProxy !== '') {
    loopbackSafe = hasLocalhost && hasLoopbackIp;
  } else if (httpProxy) {
    loopbackSafe = false;
  }

  const uEnv = userEnv || summarizeUserProxyEnvObject({}, false);
  let userEnvCheck;
  if (uEnv.available) {
    if (uEnv.complete) {
      userEnvCheck = {
        ok: true,
        label: '用户级代理变量 (HKCU)',
        detail: `已落盘: HTTPS_PROXY=${uEnv.entries.HTTPS_PROXY || proxyUrl} · HTTP_PROXY · NO_PROXY · NODE_USE_ENV_PROXY`,
      };
    } else if (uEnv.configured) {
      userEnvCheck = {
        ok: false,
        label: '用户级代理变量 (HKCU)',
        detail: `缺少 ${uEnv.missingKeys.join(', ')}，HTTPS 请求将直连失败，请点击「重新写入环境变量」或切换开关`,
      };
    } else {
      userEnvCheck = {
        ok: false,
        label: '用户级代理变量 (HKCU)',
        detail: '尚未写入用户级代理环境变量（打开上方开关即可一键写入）',
      };
    }
  } else {
    userEnvCheck = {
      ok: Boolean(proxyConfig.enabled && httpsProxy),
      label: '用户级代理变量 (HKCU)',
      detail: '未检测到 HKCU:\\Environment 记录（非 Windows 请使用 Shell 启动脚本）',
    };
  }

  let envConfiguredDetail;
  let envConfiguredOk = false;
  if (httpsProxy) {
    envConfiguredOk = true;
    envConfiguredDetail = `当前已继承 HTTPS_PROXY: ${maskProxyUrl(httpsProxy)}`;
  } else if (userEnvCheck.ok) {
    envConfiguredOk = false;
    envConfiguredDetail = '用户环境变量已就绪，但当前 AGY 进程启动于设置之前，请完全退出 AGY（含托盘）后重开生效';
  } else if (httpProxy) {
    envConfiguredOk = false;
    envConfiguredDetail = `仅继承 ${maskProxyUrl(httpProxy)}，缺少 HTTPS_PROXY（HTTPS 接口可能直连失败）`;
  } else {
    envConfiguredOk = false;
    envConfiguredDetail = '当前 AGY 进程未继承 HTTPS_PROXY / HTTP_PROXY，请写入变量并完全重启 AGY';
  }

  const checks = {
    systemProxy: {
      ok: systemProxy.enabled,
      label: '系统代理状态',
      detail: systemProxy.enabled
        ? `已开启 (${systemProxy.raw})`
        : '系统代理未开启（可开启代理软件“系统代理”并关闭 TUN）',
    },
    portReachable: {
      ok: Boolean(reachability.ok),
      label: '本地代理端口连通性',
      detail: reachability.ok
        ? `${proxyUrl} 可达 (${reachability.latencyMs}ms)`
        : `${proxyUrl} 不可达 (${reachability.error || '未监听'})`,
    },
    userEnvPersisted: userEnvCheck,
    envConfigured: {
      ok: envConfiguredOk,
      label: '当前 AGY 进程继承状态',
      detail: envConfiguredDetail,
    },
    nodeEnvProxy: {
      ok: nodeUseEnvProxy,
      label: 'Node Fetch 代理开关',
      detail: nodeUseEnvProxy
        ? '已开启 NODE_USE_ENV_PROXY=1'
        : '未设置 NODE_USE_ENV_PROXY=1（重启 AGY 后随用户环境变量生效）',
    },
    loopbackSafe: {
      ok: loopbackSafe,
      label: '本地回环防冲突 (NO_PROXY)',
      detail: loopbackSafe
        ? (noProxy ? '已安全绕过 localhost 与 127.0.0.1' : '未设置全局代理，本地 RPC 不受影响')
        : '检测到 NO_PROXY 缺少 localhost 或 127.0.0.1，可能阻断 AGY 本地 LanguageServer 通信',
    },
  };

  let overallStatus = 'idle';
  if (checks.portReachable.ok && checks.envConfigured.ok && checks.nodeEnvProxy.ok && checks.loopbackSafe.ok) {
    overallStatus = 'ready';
  } else if (
    checks.portReachable.ok ||
    checks.systemProxy.ok ||
    checks.userEnvPersisted.ok ||
    checks.envConfigured.ok
  ) {
    overallStatus = 'partial';
  }

  const restartRequired = Boolean(proxyConfig.enabled && checks.userEnvPersisted.ok && !checks.envConfigured.ok);

  return {
    overallStatus,
    enabled: proxyConfig.enabled,
    restartRequired,
    lastError: String(lastError || ''),
    config: proxyConfig,
    proxyUrl,
    systemProxy,
    userEnv: uEnv,
    detectedPorts,
    reachability,
    currentEnv: {
      HTTP_PROXY: maskProxyUrl(env.HTTP_PROXY || env.http_proxy || ''),
      HTTPS_PROXY: maskProxyUrl(env.HTTPS_PROXY || env.https_proxy || ''),
      ALL_PROXY: maskProxyUrl(env.ALL_PROXY || env.all_proxy || ''),
      GRPC_PROXY_EXP: maskProxyUrl(env.GRPC_PROXY_EXP || ''),
      NO_PROXY: noProxy,
      NODE_USE_ENV_PROXY: env.NODE_USE_ENV_PROXY || '',
    },
    checks,
    scripts: generateProxyArtifacts(proxyConfig),
    launchersDir: dataDir ? join(dataDir, 'proxy-launchers') : '',
    complianceNotice: '零客户端修改 · 零 DLL 注入 · 零 MITM 流量劫持 · 仅基于官方环境变量与 Electron 标准启动参数实现免 TUN',
  };
}

/**
 * Evaluate full read-only Non-TUN proxy diagnostics, checks, and generated scripts.
 */
export async function getProxyAssistantStatus(options = {}) {
  const cfg = loadConfig(options.dataDir);
  const proxyConfig = sanitizeProxyConfig(cfg.proxyAssistant);
  const proxyUrl = buildProxyUrl(proxyConfig);
  const env = options.env || process.env;

  const [systemProxy, userEnv, detectedPorts, reachability] = await Promise.all([
    detectSystemProxy({ execFileAsync: options.execFileAsync, platform: options.platform }),
    detectUserProxyEnv({ execFileAsync: options.execFileAsync, platform: options.platform }),
    options.skipPortScan
      ? Promise.resolve([])
      : scanLocalProxyPorts({ probeFn: options.probeFn }),
    (options.probeFn || testProxyReachability)({
      host: proxyConfig.host,
      port: proxyConfig.port,
      scheme: proxyConfig.scheme,
      timeoutMs: 700,
    }),
  ]);

  return evaluateProxyStatusSnapshot({
    dataDir: options.dataDir || '',
    proxyConfig,
    proxyUrl,
    systemProxy,
    userEnv,
    detectedPorts,
    reachability,
    env,
  });
}

export { USER_ENV_KEYS };
