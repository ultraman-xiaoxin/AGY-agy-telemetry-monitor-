import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COLLECTOR = join(__dirname, '..', 'hooks', 'collector.mjs');

test('hooks/collector.mjs logs passive events and never blocks Stop or other hooks', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-hook-'));
  try {
    const events = [
      { hookEventName: 'SessionStart', conversationId: 'conv-abc', modelName: 'gemini-4-neon' },
      { hookEventName: 'PostToolUse', conversationId: 'conv-abc', stepIdx: 3, toolCall: { id: 't1', name: 'read_file' } },
      { hookEventName: 'Stop', conversationId: 'conv-abc', terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    ];

    for (const ev of events) {
      const res = spawnSync(process.execPath, [COLLECTOR], {
        input: JSON.stringify(ev),
        encoding: 'utf-8',
        env: { ...process.env, PLUGIN_DATA: dataDir },
      });
      assert.equal(res.status, 0);
      const out = JSON.parse(res.stdout.trim());
      if (ev.hookEventName === 'Stop') {
        assert.deepEqual(out, { decision: 'stop' });
      } else {
        assert.deepEqual(out, {});
      }
    }

    const logFile = join(dataDir, 'hooks_events.jsonl');
    assert.equal(existsSync(logFile), true);
    const lines = readFileSync(logFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.equal(lines[1].toolName, 'read_file');
    assert.equal(lines[2].terminationReason, 'NO_TOOL_CALL');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
