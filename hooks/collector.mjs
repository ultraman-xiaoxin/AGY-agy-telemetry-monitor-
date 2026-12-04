/**
 * Passive lifecycle hook telemetry collector.
 * Strictly read-only observation: never registers PreToolUse and never blocks AGY.
 * Always exits 0 and emits `{}` (or `{"decision":"stop"}` for Stop).
 */
import { appendHookEvent } from '../core/hooks-store.mjs';
import { resolvePluginDataDir } from '../core/paths.mjs';

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    process.stdin.on('error', () => resolve(''));
  });
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) {
      payload = JSON.parse(raw);
    }
  } catch {
    payload = {};
  }

  const hookEventName = String(payload?.hookEventName || '');

  try {
    const dataDir = resolvePluginDataDir();
    const record = {
      ts: new Date().toISOString(),
      hookEventName,
      conversationId: payload?.conversationId || null,
      modelName: payload?.modelName || null,
      stepIdx: payload?.stepIdx ?? null,
      invocationNum: payload?.invocationNum ?? null,
      toolId: payload?.toolCall?.id || null,
      toolName: payload?.toolCall?.name || null,
      error: payload?.error ? String(payload.error).slice(0, 300) : null,
      terminationReason: payload?.terminationReason || null,
      fullyIdle: payload?.fullyIdle ?? null,
    };
    appendHookEvent(dataDir, record);
  } catch {
    // Passive collector must never fail or block the agent loop
  }

  const output = hookEventName === 'Stop' ? { decision: 'stop' } : {};
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch(() => {
  process.stdout.write('{}\n');
});
