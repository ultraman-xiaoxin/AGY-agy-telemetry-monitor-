import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  ALLOWED_SCRIPT_NAMES,
  applyUserProxyEnv,
  buildApplyUserEnvScript,
  buildClearUserEnvScript,
  buildProxyUrl,
  clearUserProxyEnv,
  detectSystemProxy,
  detectUserProxyEnv,
  encodePowerShellCommand,
  generateProxyArtifacts,
  getProxyAssistantStatus,
  normalizeBypassList,
  testProxyReachability,
  verifyProxyTunnel,
  writeProxyLaunchers,
} from '../core/proxy-assistant.mjs';

const execFileAsync = promisify(execFile);

function decodePsArgs(args = []) {
  const idx = args.indexOf('-EncodedCommand');
  if (idx !== -1 && args[idx + 1]) {
    return Buffer.from(args[idx + 1], 'base64').toString('utf16le');
  }
  return args.join(' ');
}

test('normalizeBypassList always preserves localhost, 127.0.0.1, and ::1', () => {
  const res = normalizeBypassList('example.com;*.internal');
  assert.equal(res, 'localhost,127.0.0.1,::1,example.com,*.internal');
  assert.equal(normalizeBypassList(''), 'localhost,127.0.0.1,::1');
});

test('buildProxyUrl sanitizes invalid host and port safely', () => {
  assert.equal(buildProxyUrl({ scheme: 'socks5', host: '127.0.0.1', port: 10808 }), 'socks5://127.0.0.1:10808');
  assert.equal(buildProxyUrl({ scheme: 'http', host: 'bad host;rm -rf', port: 99999 }), 'http://127.0.0.1:7890');
});

test('detectSystemProxy parses Windows simple and per-protocol ProxyServer strings', async () => {
  const simple = await detectSystemProxy({
    platform: 'win32',
    execFileAsync: async () => ({
      stdout: JSON.stringify({ ProxyEnable: 1, ProxyServer: '127.0.0.1:7890', ProxyOverride: 'localhost;127.*' }),
    }),
  });
  assert.equal(simple.enabled, true);
  assert.equal(simple.host, '127.0.0.1');
  assert.equal(simple.port, 7890);

  const perProto = await detectSystemProxy({
    platform: 'win32',
    execFileAsync: async () => ({
      stdout: JSON.stringify({ ProxyEnable: 1, ProxyServer: 'http=127.0.0.1:7897;https=127.0.0.1:7897', ProxyOverride: '' }),
    }),
  });
  assert.equal(perProto.enabled, true);
  assert.equal(perProto.scheme, 'http');
  assert.equal(perProto.port, 7897);
});

test('testProxyReachability succeeds on open local TCP listener and fails on closed port', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const okRes = await testProxyReachability({ host: '127.0.0.1', port, timeoutMs: 800 });
    assert.equal(okRes.ok, true);
    assert.equal(typeof okRes.latencyMs, 'number');
    assert.ok(okRes.latencyMs >= 0);

    await new Promise((resolve) => server.close(resolve));
    const failRes = await testProxyReachability({ host: '127.0.0.1', port, timeoutMs: 300 });
    assert.equal(failRes.ok, false);
  } finally {
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test('generateProxyArtifacts and writeProxyLaunchers output all 5 clean launcher scripts', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-proxy-'));
  try {
    const { dir, files } = writeProxyLaunchers(dataDir, {
      scheme: 'http',
      host: '127.0.0.1',
      port: 7897,
      bypassList: 'corp.local',
      agyExecutablePath: 'C:\\Apps\\Antigravity.exe',
    });
    assert.equal(files.length, ALLOWED_SCRIPT_NAMES.length);
    for (const f of files) {
      assert.equal(existsSync(f.path), true);
    }
    const bat = readFileSync(join(dir, 'launch-agy-proxy.bat'), 'utf-8');
    assert.match(bat, /NODE_USE_ENV_PROXY=1/);
    assert.match(bat, /NO_PROXY=localhost,127\.0\.0\.1,::1,corp\.local/);
    assert.match(bat, /--proxy-server="http:\/\/127\.0\.0\.1:7897"/);
    assert.match(bat, /C:\\Apps\\Antigravity\.exe/);

    const scripts = generateProxyArtifacts({ host: '127.0.0.1', port: 7890 });
    assert.equal(scripts.length, 5);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('getProxyAssistantStatus flags unsafe NO_PROXY and validates HKCU user env persistence', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-proxy-status-'));
  try {
    const status = await getProxyAssistantStatus({
      dataDir,
      skipPortScan: true,
      platform: 'win32',
      execFileAsync: async (_bin, args) => {
        const cmd = args.join(' ');
        if (cmd.includes('Internet Settings')) {
          return { stdout: '' };
        }
        return {
          stdout: JSON.stringify({
            HTTP_PROXY: 'http://127.0.0.1:7897',
            HTTPS_PROXY: null,
            ALL_PROXY: 'http://127.0.0.1:7897',
            NO_PROXY: 'localhost,127.0.0.1,::1',
            NODE_USE_ENV_PROXY: '1',
          }),
        };
      },
      probeFn: async () => ({ ok: true, latencyMs: 2, error: null }),
      env: {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'example.com',
        NODE_USE_ENV_PROXY: '1',
      },
    });
    assert.equal(status.checks.portReachable.ok, true);
    assert.equal(status.checks.envConfigured.ok, true);
    assert.equal(status.checks.nodeEnvProxy.ok, true);
    assert.equal(status.checks.loopbackSafe.ok, false);
    assert.equal(status.checks.userEnvPersisted.ok, false);
    assert.match(status.checks.userEnvPersisted.detail, /HTTPS_PROXY/);
    assert.equal(status.overallStatus, 'partial');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('detectUserProxyEnv reports complete vs incomplete HKCU Environment keys', async () => {
  const missingHttps = await detectUserProxyEnv({
    platform: 'win32',
    execFileAsync: async () => ({
      stdout: JSON.stringify({
        HTTP_PROXY: 'http://127.0.0.1:7897',
        HTTPS_PROXY: null,
        NO_PROXY: 'localhost,127.0.0.1,::1',
        NODE_USE_ENV_PROXY: '1',
      }),
    }),
  });
  assert.equal(missingHttps.available, true);
  assert.equal(missingHttps.complete, false);
  assert.deepEqual(missingHttps.missingKeys, ['HTTPS_PROXY']);

  const complete = await detectUserProxyEnv({
    platform: 'win32',
    execFileAsync: async () => ({
      stdout: JSON.stringify({
        HTTP_PROXY: 'http://127.0.0.1:7897',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: 'http://127.0.0.1:7897',
        GRPC_PROXY_EXP: 'http://127.0.0.1:7897',
        NO_PROXY: 'localhost,127.0.0.1,::1',
        NODE_USE_ENV_PROXY: '1',
      }),
    }),
  });
  assert.equal(complete.complete, true);
  assert.deepEqual(complete.missingKeys, []);
});

test('applyUserProxyEnv and clearUserProxyEnv write HKCU Environment atomically via EncodedCommand with readback verification', async () => {
  const calls = [];
  const mockExec = async (bin, args) => {
    const decoded = decodePsArgs(args);
    calls.push({ bin, args, decoded });
    if (decoded.includes('Set-ItemProperty')) {
      return {
        stdout: JSON.stringify({
          HTTP_PROXY: 'http://127.0.0.1:7897',
          HTTPS_PROXY: 'http://127.0.0.1:7897',
          ALL_PROXY: 'http://127.0.0.1:7897',
          GRPC_PROXY_EXP: 'http://127.0.0.1:7897',
          NO_PROXY: 'localhost,127.0.0.1,::1,corp.local',
          NODE_USE_ENV_PROXY: '1',
        }),
      };
    }
    return { stdout: '' };
  };

  const onRes = await applyUserProxyEnv(
    { scheme: 'http', host: '127.0.0.1', port: 7897, bypassList: 'corp.local' },
    { platform: 'win32', execFileAsync: mockExec }
  );
  assert.equal(onRes.ok, true);
  assert.equal(onRes.applied, true);
  assert.equal(onRes.userEnv.complete, true);
  assert.ok(calls[0].args.includes('-EncodedCommand'));
  assert.match(calls[0].decoded, /Set-ItemProperty/);
  assert.match(calls[0].decoded, /SendMessageTimeout/);
  assert.match(calls[0].decoded, /HTTPS_PROXY\s*=\s*'http:\/\/127\.0\.0\.1:7897'/);

  const badReadback = await applyUserProxyEnv(
    { scheme: 'http', host: '127.0.0.1', port: 7897, bypassList: 'corp.local' },
    {
      platform: 'win32',
      execFileAsync: async () => ({
        stdout: JSON.stringify({
          HTTP_PROXY: 'http://127.0.0.1:7897',
          HTTPS_PROXY: null,
          NO_PROXY: 'localhost,127.0.0.1,::1,corp.local',
          NODE_USE_ENV_PROXY: '1',
        }),
      }),
    }
  );
  assert.equal(badReadback.ok, false);
  assert.equal(badReadback.applied, false);
  assert.deepEqual(badReadback.missingKeys, ['HTTPS_PROXY']);

  const offRes = await clearUserProxyEnv({ platform: 'win32', execFileAsync: mockExec });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.applied, true);
  assert.ok(calls[1].args.includes('-EncodedCommand'));
  assert.match(calls[1].decoded, /Remove-ItemProperty/);
});

test('generated PowerShell scripts pass real Windows PowerShell AST parser with zero syntax errors', { skip: process.platform !== 'win32' }, async () => {
  const artifacts = generateProxyArtifacts({
    scheme: 'http',
    host: '127.0.0.1',
    port: 7897,
    bypassList: 'localhost,127.0.0.1,::1,.local',
    agyExecutablePath: 'C:\\Apps\\Antigravity.exe',
  });
  const psScripts = [
    { name: 'internal-apply', content: buildApplyUserEnvScript({ host: '127.0.0.1', port: 7897 }) },
    { name: 'internal-clear', content: buildClearUserEnvScript() },
    ...artifacts.filter((s) => s.name.endsWith('.ps1')).map((s) => ({ name: s.name, content: s.content })),
  ];

  for (const item of psScripts) {
    const b64 = Buffer.from(item.content, 'utf-8').toString('base64');
    const astCheckPs = [
      '$errors = $null',
      '$tokens = $null',
      `$code = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`,
      '[void][System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors)',
      'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
      "Write-Output 'AST_OK'",
    ].join('\r\n');
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(astCheckPs)], {
      timeout: 8000,
      windowsHide: true,
    });
    assert.match(stdout, /AST_OK/, `${item.name} must parse without PowerShell syntax errors`);
  }
});

test('verifyProxyTunnel validates HTTP CONNECT 200 success and 502 failure cleanly', async () => {
  const okServer = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
  });
  await new Promise((resolve) => okServer.listen(0, '127.0.0.1', resolve));
  const okPort = okServer.address().port;

  const failServer = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
  });
  await new Promise((resolve) => failServer.listen(0, '127.0.0.1', resolve));
  const failPort = failServer.address().port;

  try {
    const okRes = await verifyProxyTunnel({ scheme: 'http', host: '127.0.0.1', port: okPort, timeoutMs: 1000 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.tcpOk, true);
    assert.equal(okRes.tunnelOk, true);
    assert.match(okRes.tunnelStatus, /200/);

    const failRes = await verifyProxyTunnel({ scheme: 'http', host: '127.0.0.1', port: failPort, timeoutMs: 1000 });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.tcpOk, true);
    assert.equal(failRes.tunnelOk, false);
    assert.match(failRes.error, /502/);
  } finally {
    await new Promise((resolve) => okServer.close(resolve));
    await new Promise((resolve) => failServer.close(resolve));
  }
});
