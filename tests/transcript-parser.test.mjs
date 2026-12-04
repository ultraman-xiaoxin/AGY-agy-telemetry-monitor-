import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearTranscriptCache, parseArgValue, parseTranscriptFile, parseTranscriptText } from '../core/transcript-parser.mjs';

test('parseArgValue unwraps JSON-encoded strings safely', () => {
  assert.equal(parseArgValue('"Running check"'), 'Running check');
  assert.deepEqual(parseArgValue('[1,2,3]'), [1, 2, 3]);
  assert.equal(parseArgValue('plain text'), 'plain text');
});

test('parseTranscriptText extracts effective tokens, tool calls, and real vs false-positive quota warnings', () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-04T04:00:00Z',
      content: '<USER_REQUEST>\n统计本地 Token 与进程\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-04T04:00:05Z',
      model: 'gemini-4-neon-high',
      input_tokens: 2000,
      cache_read_tokens: 8000,
      output_tokens: 400,
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Run tests"' } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      created_at: '2026-12-04T04:01:05Z',
      content: 'Encountered error: HTTP 429 RESOURCE_EXHAUSTED rate limit exceeded',
    }),
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      created_at: '2026-12-04T04:01:06Z',
      content: 'Showing lines 1-100 of 100\nMAX_TOKEN_BUDGET_EXCEEDED quota docs example',
    }),
    '{broken-trailing-json',
  ].join('\n');

  const parsed = parseTranscriptText(lines, 'conv-v2');
  assert.equal(parsed.userInputs, 1);
  assert.equal(parsed.firstPrompt, '统计本地 Token 与进程');
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].effectiveInputTokens, 10000);
  assert.equal(parsed.turns[0].totalTokens, 10400);
  assert.equal(parsed.turns[0].toolCalls[0].name, 'run_command');
  assert.equal(parsed.turns[0].toolCalls[0].summary, 'Run tests');
  assert.equal(parsed.quotaEvents.length, 1);
});

test('parseTranscriptFile caches by mtime/size and refreshes on update', () => {
  clearTranscriptCache();
  const dir = mkdtempSync(join(tmpdir(), 'agy-tp2-'));
  try {
    const file = join(dir, 'transcript.jsonl');
    writeFileSync(file, `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-flash', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50 })}\n`);

    const p1 = parseTranscriptFile(file, 'conv-1');
    const p2 = parseTranscriptFile(file, 'conv-1');
    assert.equal(p1, p2);

    writeFileSync(
      file,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-flash', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50 })}\n` +
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-flash', input_tokens: 20, cache_read_tokens: 100, output_tokens: 30 })}\n`
    );
    const p3 = parseTranscriptFile(file, 'conv-1');
    assert.notEqual(p3, p1);
    assert.equal(p3.turns.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
