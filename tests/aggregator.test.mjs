import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTelemetrySnapshot } from '../core/aggregator.mjs';
import { clearTranscriptCache } from '../core/transcript-parser.mjs';
import { appendHookEvent } from '../core/hooks-store.mjs';

test('buildTelemetrySnapshot builds v2 metrics without removed AGY built-in panels', async () => {
  clearTranscriptCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-agg2-'));
  const appData = join(root, 'appData');
  const dataDir = join(root, 'pluginData');
  const convId = '11111111-1111-4111-8111-111111111111';

  try {
    const logs = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });

    const now = new Date('2026-12-04T10:00:00Z');
    writeFileSync(join(logs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-04T09:50:00Z', content: 'Analyze tokens' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T09:51:00Z',
        model: 'gemini-4-pro',
        input_tokens: 4000,
        cache_read_tokens: 6000,
        output_tokens: 500,
        tool_calls: [{ name: 'read_file', args: { Path: '"a.js"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T09:58:00Z',
        model: 'gemini-4-flash',
        input_tokens: 1000,
        cache_read_tokens: 3000,
        output_tokens: 200,
        tool_calls: [],
      }),
    ].join('\n'));

    appendHookEvent(dataDir, {
      ts: '2026-12-04T09:59:30Z',
      hookEventName: 'PreInvocation',
      conversationId: convId,
      toolName: 'read_file',
    });

    const snap = await buildTelemetrySnapshot({
      appDataDirs: [appData],
      dataDir,
      activeConversationId: convId,
      scope: 'current',
      range: 'session',
      enrich: false,
      processOptions: {
        platform: 'win32',
        execFileAsync: async () => ({
          stdout: JSON.stringify([{ ProcessName: 'node', Id: 99, WorkingSet64: 52428800, CPU: 1.5 }]),
        }),
        env: { HTTP_PROXY: 'http://127.0.0.1:7890' },
      },
      now,
    });

    assert.equal('cacheTimeline' in snap, false);
    assert.equal('tasks' in snap, false);
    assert.equal('subagents' in snap, false);

    assert.equal(snap.kpis.requests, 2);
    assert.equal(snap.kpis.inputTokens, 14000);
    assert.equal(snap.kpis.outputTokens, 700);
    assert.equal(snap.kpis.totalTokens, 14700);
    assert.equal(snap.kpis.avgTokensPerCall, 7350);
    assert.equal(snap.kpis.activeCallCount, 1);

    assert.equal(snap.callStream.length, 2);
    assert.equal(snap.callStream[0].stepIndex, 2);
    assert.equal(snap.inFlight.length, 1);
    assert.equal(snap.dailyTrend.length, 14);
    assert.equal(snap.heatmaps.insights.activeDays, 1);
    assert.equal(snap.quota.pace.requestsPerHour5h, 0.4);
    assert.equal(snap.processes.processCount, 1);
    assert.equal(snap.processes.proxyEnv.hasProxyEnv, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
