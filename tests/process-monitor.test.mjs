import test from 'node:test';
import assert from 'node:assert/strict';
import { getProcessTelemetry, listAllowedProcesses, maskProxyUrl, readProxyEnvDiagnostics } from '../core/process-monitor.mjs';

test('maskProxyUrl hides embedded credentials while preserving scheme and host', () => {
  assert.equal(maskProxyUrl('http://alice:secret123@127.0.0.1:7890'), 'http://***:***@127.0.0.1:7890');
  assert.equal(maskProxyUrl('socks5://token@localhost:1080'), 'socks5://***@localhost:1080');
  assert.equal(maskProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
});

test('readProxyEnvDiagnostics reads standard proxy env vars safely and masks credentials', () => {
  const diag = readProxyEnvDiagnostics({
    HTTPS_PROXY: 'http://user:pw@proxy.local:8080',
    NO_PROXY: 'localhost,127.0.0.1',
    SECRET_API_KEY: 'must-never-appear',
  });
  assert.equal(diag.hasProxyEnv, true);
  assert.equal(diag.entries.length, 2);
  assert.equal(diag.entries[0].value, 'http://***:***@proxy.local:8080');
  assert.equal(diag.entries.some((e) => e.name === 'SECRET_API_KEY'), false);
});

test('listAllowedProcesses handles Windows single-object JSON and filters allowlist', async () => {
  const single = await listAllowedProcesses({
    platform: 'win32',
    execFileAsync: async () => ({
      stdout: JSON.stringify({ ProcessName: 'node', Id: 1234, WorkingSet64: 104857600, CPU: 4.56 }),
    }),
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].name, 'node');
  assert.equal(single[0].memoryMB, 100);
  assert.equal(single[0].cpuSec, 4.6);

  const filtered = await listAllowedProcesses({
    platform: 'win32',
    execFileAsync: async () => ({
      stdout: JSON.stringify([
        { ProcessName: 'Antigravity', Id: 10, WorkingSet64: 524288000, CPU: 12.1 },
        { ProcessName: 'chrome', Id: 20, WorkingSet64: 999999999, CPU: 99.9 },
      ]),
    }),
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].name, 'Antigravity');
});

test('getProcessTelemetry degrades gracefully when OS process command fails', async () => {
  const res = await getProcessTelemetry({
    platform: 'win32',
    execFileAsync: async () => { throw new Error('timeout'); },
    env: {},
  });
  assert.equal(res.processCount, 0);
  assert.ok(res.self.pid > 0);
  assert.equal(res.proxyEnv.hasProxyEnv, false);
});
