/**
 * Optional read-only ConversationService enricher.
 * Uses only the documented Connect HTTP+JSON ListConversations endpoint with a short
 * timeout and silent fallback when LS credentials are unavailable or unreachable.
 */

const CACHE_TTL_MS = 15_000;
let cachedResult = null;
let cachedAt = 0;

/**
 * Fetch conversation titles and runState from AGY ConversationService if reachable.
 * @param {{ timeoutMs?: number, force?: boolean }} options
 */
export async function fetchConversationMetadata(options = {}) {
  const now = Date.now();
  if (!options.force && cachedResult && now - cachedAt < CACHE_TTL_MS) {
    return cachedResult;
  }

  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return { available: false, byId: {} };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 1500);

  try {
    const resp = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ pageSize: 100, includeArchived: true }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      return { available: false, byId: {} };
    }
    const payload = await resp.json();
    const byId = {};
    for (const c of payload?.conversations || []) {
      if (!c?.id) continue;
      byId[c.id] = {
        title: c.annotations?.title || c.state?.summary || '',
        runState: c.state?.runState || '',
        parentConversationId: c.metadata?.parentConversationId || null,
        updateTime: c.state?.updateTime || null,
      };
    }
    cachedResult = { available: true, byId };
    cachedAt = now;
    return cachedResult;
  } catch {
    return { available: false, byId: {} };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Clear in-memory enricher cache (for tests).
 */
export function clearEnricherCache() {
  cachedResult = null;
  cachedAt = 0;
}
