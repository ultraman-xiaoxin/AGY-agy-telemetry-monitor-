/**
 * Incremental read-only parser for AGY `transcript.jsonl`.
 * Focused strictly on Token analytics, AI call history, and quota/rate-limit signals
 * (removes overlapping AGY built-in context/cache, task-step, and subagent views).
 */
import { readFileSync } from 'node:fs';
import { safeStat } from './paths.mjs';

const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|rate.?limit|MAX_TOKEN_BUDGET_EXCEEDED|MAX_INVOCATIONS|exhausted your capacity/i;
const ERROR_RE = /Encountered error|Command exited with code (?!0\b)\d+|HTTP Error \d{3}/i;

const transcriptCache = new Map();

/**
 * Safely unwrap AGY JSON-encoded tool argument values.
 * @param {unknown} value
 * @returns {unknown}
 */
export function parseArgValue(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * Normalize a tool call's arguments object by unwrapping JSON-encoded string values.
 * @param {unknown} rawArgs
 * @returns {Record<string, unknown>}
 */
export function normalizeToolArgs(rawArgs) {
  const parsed = parseArgValue(rawArgs);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = parseArgValue(v);
  }
  return out;
}

/**
 * Normalize `tool_calls` from a PLANNER_RESPONSE entry (array or JSON string).
 * @param {unknown} rawToolCalls
 * @returns {Array<{ name: string, summary: string }>}
 */
function normalizeToolCalls(rawToolCalls) {
  const arr = Array.isArray(rawToolCalls)
    ? rawToolCalls
    : (typeof rawToolCalls === 'string' ? parseArgValue(rawToolCalls) : null);
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((tc) => tc && typeof tc === 'object' && typeof tc.name === 'string')
    .map((tc) => {
      const args = normalizeToolArgs(tc.args);
      let summary = tc.name;
      if (args.toolSummary) summary = String(args.toolSummary);
      else if (args.Path) summary = String(args.Path).split(/[/\\]/).pop() || String(args.Path);
      else if (args.CommandLine) {
        const cmd = String(args.CommandLine).replace(/\s+/g, ' ').trim();
        summary = cmd.length > 64 ? `${cmd.slice(0, 61)}...` : cmd;
      }
      return { name: tc.name, summary };
    });
}

/**
 * Extract a concise human-readable preview from the first user prompt.
 * @param {string} raw
 * @returns {string}
 */
function extractPromptPreview(raw) {
  if (typeof raw !== 'string') return '';
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const text = (match ? match[1] : raw).replace(/\s+/g, ' ').trim();
  return text.length > 90 ? `${text.slice(0, 87)}...` : text;
}

/**
 * Parse raw JSONL text of a transcript into token, call, and quota telemetry.
 * @param {string} text
 * @param {string} conversationId
 */
export function parseTranscriptText(text, conversationId) {
  const turns = [];
  const quotaEvents = [];

  let userInputs = 0;
  let firstPrompt = '';
  let firstTimestamp = null;
  let lastTimestamp = null;

  const lines = (text || '').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    const ts = typeof entry.created_at === 'string' ? entry.created_at : null;
    if (ts) {
      if (!firstTimestamp) firstTimestamp = ts;
      lastTimestamp = ts;
    }

    const type = entry.type;
    if (type === 'USER_INPUT') {
      userInputs += 1;
      if (!firstPrompt && typeof entry.content === 'string') {
        firstPrompt = extractPromptPreview(entry.content);
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const inputTokens = Math.max(0, Number(entry.input_tokens) || 0);
      const cacheReadTokens = Math.max(0, Number(entry.cache_read_tokens) || 0);
      const effectiveInputTokens = inputTokens + cacheReadTokens;
      const outputTokens = Math.max(0, Number(entry.output_tokens) || 0);
      const totalTokens = effectiveInputTokens + outputTokens;
      const toolCalls = normalizeToolCalls(entry.tool_calls);

      turns.push({
        stepIndex: Number(entry.step_index) || turns.length,
        createdAt: ts,
        model: String(entry.model || 'unknown'),
        inputTokens,
        cacheReadTokens,
        effectiveInputTokens,
        outputTokens,
        totalTokens,
        toolCalls,
      });
      continue;
    }

    // GENERIC or error step: detect real quota / 429 alerts without false positives on docs or passing commands
    const content = typeof entry.content === 'string' ? entry.content : '';
    const errText = typeof entry.error === 'string' ? entry.error : '';
    const combinedErr = errText || content;
    if (combinedErr) {
      const isDocOrPassingCmd =
        content.includes('Showing lines ') ||
        content.includes('Command exited with code 0.');
      const looksLikeRealQuotaErr =
        Boolean(errText && QUOTA_RE.test(errText)) ||
        (!isDocOrPassingCmd &&
          (ERROR_RE.test(content) || /\b429\b|RESOURCE_EXHAUSTED|exhausted your capacity|rate.?limit(?: exceeded)?/i.test(content)) &&
          QUOTA_RE.test(content));

      if (looksLikeRealQuotaErr) {
        quotaEvents.push({
          conversationId,
          stepIndex: Number(entry.step_index) || 0,
          createdAt: ts,
          source: 'transcript',
          excerpt: combinedErr.replace(/\s+/g, ' ').trim().slice(0, 180),
        });
      }
    }
  }

  return {
    conversationId,
    userInputs,
    firstPrompt,
    firstTimestamp,
    lastTimestamp,
    turns,
    quotaEvents,
  };
}

/**
 * Parse a transcript.jsonl file using (mtimeMs, size) caching.
 * @param {string} filePath
 * @param {string} conversationId
 */
export function parseTranscriptFile(filePath, conversationId) {
  const st = safeStat(filePath);
  if (!st || !st.isFile) return null;

  const hit = transcriptCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.parsed;
  }

  let text = '';
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return hit ? hit.parsed : null;
  }

  const parsed = parseTranscriptText(text, conversationId);
  parsed.mtimeMs = st.mtimeMs;
  parsed.size = st.size;
  transcriptCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return parsed;
}

/**
 * Clear in-memory transcript cache (for tests).
 */
export function clearTranscriptCache() {
  transcriptCache.clear();
}
