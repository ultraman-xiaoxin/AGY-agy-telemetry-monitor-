/**
 * Telemetry aggregator (v2): combines parsed AGY transcripts, passive hook events,
 * optional ConversationService metadata, pricing/quota configs, and read-only
 * process telemetry into a unified dashboard snapshot without duplicating AGY
 * built-in context/task/subagent views.
 */
import { findAppDataDirs, listTranscriptFiles, resolvePluginDataDir } from './paths.mjs';
import { parseTranscriptFile } from './transcript-parser.mjs';
import { calculateTurnCost, loadConfig } from './pricing.mjs';
import { readHookEvents } from './hooks-store.mjs';
import { fetchConversationMetadata } from './conversation-enricher.mjs';
import { getProcessTelemetry } from './process-monitor.mjs';

const RANGE_MS = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

function toLocalDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function quantizeLevel(value, maxVal) {
  if (!value || value <= 0 || !maxVal || maxVal <= 0) return 0;
  const ratio = value / maxVal;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function deriveStatus(parsed, hookState, remoteMeta, nowMs) {
  if (remoteMeta?.runState === 'RUN_STATE_RUNNING') return 'running';
  if (hookState && hookState.fullyIdle === false) return 'running';
  const lastMs = parsed.lastTimestamp ? Date.parse(parsed.lastTimestamp) : parsed.mtimeMs;
  if (lastMs && nowMs - lastMs < 45_000) return 'active';
  return 'idle';
}

/**
 * Build complete v2 telemetry snapshot synchronously using pre-fetched optional
 * enricher metadata and process telemetry.
 * @param {{
 *   appDataDirs?: string[],
 *   dataDir?: string,
 *   activeConversationId?: string,
 *   scope?: 'current' | 'all',
 *   range?: 'session' | '24h' | '7d' | '30d' | 'all',
 *   enricher?: { available: boolean, byId: Record<string, any> },
 *   processes?: Record<string, any> | null,
 *   now?: Date,
 * }} options
 */
export function buildTelemetrySnapshotSync(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const nowMs = now.getTime();
  const appDataDirs = findAppDataDirs(options.appDataDirs);
  const dataDir = resolvePluginDataDir(options.dataDir);
  const config = loadConfig(dataDir);
  const hooksData = readHookEvents(dataDir);

  const enricher = options.enricher || { available: false, byId: {} };
  const processes = options.processes ?? null;

  const files = listTranscriptFiles(appDataDirs);
  const parsedById = new Map();

  for (const f of files) {
    const parsed = parseTranscriptFile(f.transcriptPath, f.conversationId);
    if (!parsed) continue;
    parsedById.set(f.conversationId, parsed);
  }

  const requestedId = options.activeConversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const activeConversationId = (requestedId && parsedById.has(requestedId))
    ? requestedId
    : (files[0]?.conversationId || '');

  const scope = options.scope === 'all' ? 'all' : 'current';
  const range = ['session', '24h', '7d', '30d', 'all'].includes(options.range)
    ? options.range
    : 'session';

  const conversations = [];
  const titleById = new Map();

  for (const f of files) {
    const p = parsedById.get(f.conversationId);
    if (!p) continue;
    const hookState = hooksData.byConversation[f.conversationId] || null;
    const remoteMeta = enricher.byId?.[f.conversationId] || null;
    const title = remoteMeta?.title || p.firstPrompt || `会话 ${f.conversationId.slice(0, 8)}`;
    titleById.set(f.conversationId, title);

    let effectiveInput = 0;
    let outputTokens = 0;
    let totalCostUsd = 0;
    for (const t of p.turns) {
      effectiveInput += t.effectiveInputTokens;
      outputTokens += t.outputTokens;
      totalCostUsd += calculateTurnCost(t, config).totalCost;
    }

    conversations.push({
      id: f.conversationId,
      title,
      updatedAt: p.lastTimestamp || new Date(f.mtimeMs).toISOString(),
      requestCount: p.turns.length,
      inputTokens: effectiveInput,
      outputTokens,
      totalTokens: effectiveInput + outputTokens,
      totalCostUsd,
      status: deriveStatus(p, hookState, remoteMeta, nowMs),
    });
  }

  const scopedIds = new Set();
  if (scope === 'all') {
    for (const id of parsedById.keys()) scopedIds.add(id);
  } else if (activeConversationId) {
    scopedIds.add(activeConversationId);
  }

  const cutoffMs = RANGE_MS[range] ? nowMs - RANGE_MS[range] : null;
  const scopedTurns = [];
  for (const id of scopedIds) {
    const p = parsedById.get(id);
    if (!p) continue;
    for (const t of p.turns) {
      const tMs = t.createdAt ? Date.parse(t.createdAt) : p.mtimeMs;
      if (cutoffMs !== null && tMs && tMs < cutoffMs) continue;
      const cost = calculateTurnCost(t, config);
      scopedTurns.push({
        conversationId: id,
        conversationTitle: titleById.get(id) || id.slice(0, 8),
        tMs: tMs || 0,
        ...t,
        cost,
      });
    }
  }
  scopedTurns.sort((a, b) => a.tMs - b.tMs || a.stepIndex - b.stepIndex);

  let reqCount = 0;
  let sumInput = 0;
  let sumOutput = 0;
  let sumCostUsd = 0;
  let recentCallCount = 0;
  const fiveMinAgo = nowMs - 5 * 60 * 1000;
  const modelMap = new Map();

  for (const item of scopedTurns) {
    reqCount += 1;
    sumInput += item.effectiveInputTokens;
    sumOutput += item.outputTokens;
    sumCostUsd += item.cost.totalCost;
    if (item.tMs >= fiveMinAgo) recentCallCount += 1;

    const mKey = item.model || 'unknown';
    if (!modelMap.has(mKey)) {
      modelMap.set(mKey, {
        model: mKey,
        label: item.cost.modelSpec.label,
        unitPricing: {
          key: item.cost.modelSpec.key,
          inputPer1M: item.cost.modelSpec.inputPer1M,
          cacheReadPer1M: item.cost.modelSpec.cacheReadPer1M,
          outputPer1M: item.cost.modelSpec.outputPer1M,
          source: item.cost.modelSpec.source || '官方 API 公开定价',
        },
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      });
    }
    const m = modelMap.get(mKey);
    m.requests += 1;
    m.inputTokens += item.effectiveInputTokens;
    m.outputTokens += item.outputTokens;
    m.totalTokens += item.totalTokens;
    m.costUsd += item.cost.totalCost;
  }

  const totalTokens = sumInput + sumOutput;
  const avgTokensPerCall = reqCount > 0 ? Math.round(totalTokens / reqCount) : 0;
  const avgCostPerCallUsd = reqCount > 0 ? sumCostUsd / reqCount : 0;

  const models = [...modelMap.values()]
    .map((m) => ({
      ...m,
      sharePct: totalTokens > 0 ? (m.totalTokens / totalTokens) * 100 : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // Build daily trend chart data (14d default, 30d when range is 30d/all)
  const trendDays = (range === '30d' || range === 'all') ? 30 : 14;
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const trendBuckets = new Map();
  const dailyTrend = [];
  for (let i = trendDays - 1; i >= 0; i -= 1) {
    const d = new Date(todayMidnight.getTime() - i * 86_400_000);
    const key = toLocalDateKey(d);
    const row = { date: key, requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
    trendBuckets.set(key, row);
    dailyTrend.push(row);
  }
  for (const item of scopedTurns) {
    if (!item.tMs) continue;
    const key = toLocalDateKey(new Date(item.tMs));
    const bucket = trendBuckets.get(key);
    if (bucket) {
      bucket.requests += 1;
      bucket.inputTokens += item.effectiveInputTokens;
      bucket.outputTokens += item.outputTokens;
      bucket.totalTokens += item.totalTokens;
      bucket.costUsd += item.cost.totalCost;
    }
  }

  // Live AI call stream (newest first, up to 100) + live in-flight sessions from passive hooks
  const inFlight = [];
  for (const [cid, hState] of Object.entries(hooksData.byConversation)) {
    if (hState.fullyIdle === false) {
      inFlight.push({
        conversationId: cid,
        conversationTitle: titleById.get(cid) || `会话 ${cid.slice(0, 8)}`,
        hookEventName: hState.lastEvent,
        lastTool: hState.lastTool,
        ts: hState.lastTs,
      });
    }
  }

  const callStream = [...scopedTurns]
    .reverse()
    .slice(0, 100)
    .map((item) => ({
      id: `${item.conversationId}:${item.stepIndex}`,
      conversationId: item.conversationId,
      conversationTitle: item.conversationTitle,
      stepIndex: item.stepIndex,
      createdAt: item.createdAt,
      model: item.model,
      modelLabel: item.cost.modelSpec.label,
      inputTokens: item.effectiveInputTokens,
      outputTokens: item.outputTokens,
      totalTokens: item.totalTokens,
      costUsd: item.cost.totalCost,
      tools: item.toolCalls,
      status: 'done',
    }));

  // Global quota windows + 84-day & 7x24 heatmaps (across all discovered local transcripts)
  const fiveHourCutoff = nowMs - 5 * 60 * 60 * 1000;
  const todayKey = toLocalDateKey(now);
  const monthPrefix = todayKey.slice(0, 7);

  let fiveHourRequests = 0;
  let dailyRequests = 0;
  let dailyTokens = 0;
  let monthlyRequests = 0;
  let monthlyCostUsd = 0;

  const dailyBuckets = new Map();
  const dailyList = [];
  for (let i = 83; i >= 0; i -= 1) {
    const d = new Date(todayMidnight.getTime() - i * 86_400_000);
    const key = toLocalDateKey(d);
    const bucket = {
      date: key,
      weekday: d.getDay(),
      requests: 0,
      tokens: 0,
      costUsd: 0,
      level: 0,
    };
    dailyBuckets.set(key, bucket);
    dailyList.push(bucket);
  }

  const hourlyMatrix = Array.from({ length: 7 }, () =>
    Array.from({ length: 24 }, () => ({
      requests: 0,
      tokens: 0,
      costUsd: 0,
      level: 0,
    }))
  );

  const rateLimitEvents = [...hooksData.quotaEvents];

  for (const p of parsedById.values()) {
    rateLimitEvents.push(...p.quotaEvents);
    for (const t of p.turns) {
      const tMs = t.createdAt ? Date.parse(t.createdAt) : p.mtimeMs;
      if (!tMs || Number.isNaN(tMs)) continue;
      const d = new Date(tMs);
      const dateKey = toLocalDateKey(d);
      const costUsd = calculateTurnCost(t, config).totalCost;

      if (tMs >= fiveHourCutoff) fiveHourRequests += 1;
      if (dateKey === todayKey) {
        dailyRequests += 1;
        dailyTokens += t.totalTokens;
      }
      if (dateKey.startsWith(monthPrefix)) {
        monthlyRequests += 1;
        monthlyCostUsd += costUsd;
      }

      if (cutoffMs === null || tMs >= cutoffMs) {
        const cell = hourlyMatrix[d.getDay()][d.getHours()];
        cell.requests += 1;
        cell.tokens += t.totalTokens;
        cell.costUsd += costUsd;
      }

      const dayBucket = dailyBuckets.get(dateKey);
      if (dayBucket) {
        dayBucket.requests += 1;
        dayBucket.tokens += t.totalTokens;
        dayBucket.costUsd += costUsd;
      }
    }
  }

  let maxDailyReq = 0;
  let activeDays = 0;
  let total84Req = 0;
  let peakDay = null;
  for (const b of dailyList) {
    if (b.requests > 0) activeDays += 1;
    total84Req += b.requests;
    if (b.requests > maxDailyReq) {
      maxDailyReq = b.requests;
      peakDay = { date: b.date, requests: b.requests, tokens: b.tokens };
    }
  }
  for (const b of dailyList) {
    b.level = quantizeLevel(b.requests, maxDailyReq);
  }

  let currentStreakDays = 0;
  for (let i = dailyList.length - 1; i >= 0; i -= 1) {
    if (dailyList[i].requests > 0) currentStreakDays += 1;
    else if (i < dailyList.length - 1) break;
  }

  const hourTotals = Array.from({ length: 24 }, () => 0);
  let maxHourReq = 0;
  for (const row of hourlyMatrix) {
    for (let h = 0; h < 24; h += 1) {
      const cell = row[h];
      hourTotals[h] += cell.requests;
      if (cell.requests > maxHourReq) maxHourReq = cell.requests;
    }
  }
  for (const row of hourlyMatrix) {
    for (const cell of row) {
      cell.level = quantizeLevel(cell.requests, maxHourReq);
    }
  }

  let peakHour = -1;
  let peakHourReq = 0;
  hourTotals.forEach((cnt, h) => {
    if (cnt > peakHourReq) {
      peakHourReq = cnt;
      peakHour = h;
    }
  });
  const peakHourLabel = peakHour >= 0
    ? `${String(peakHour).padStart(2, '0')}:00-${String(peakHour).padStart(2, '0')}:59`
    : '暂无';

  rateLimitEvents.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

  const makeQuotaItem = (used, limit) => ({
    used,
    limit,
    pct: limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : 0,
  });

  // Burn-rate pace estimation
  const requestsPerHour5h = Math.round((fiveHourRequests / 5) * 10) / 10;
  const projectedDailyRequests = Math.round(requestsPerHour5h * 24);
  const dailyRemaining = Math.max(0, config.quotas.dailyRequests - dailyRequests);
  const estHoursToDailyCap = requestsPerHour5h > 0
    ? Math.round((dailyRemaining / requestsPerHour5h) * 10) / 10
    : null;

  return {
    meta: {
      generatedAt: now.toISOString(),
      activeConversationId,
      conversationCount: conversations.length,
      scope,
      range,
      enricherAvailable: enricher.available,
      hookEventsTotal: hooksData.totalEvents,
      complianceNotice: '只读本地监测 · 零客户端修改 · 费用按模型官方 API 公开定价估算（非官方账单） · 合规免 TUN 仅使用标准环境变量与启动参数',
    },
    conversations,
    kpis: {
      requests: reqCount,
      inputTokens: sumInput,
      outputTokens: sumOutput,
      totalTokens,
      avgTokensPerCall,
      totalCostUsd: sumCostUsd,
      avgCostPerCallUsd,
      activeCallCount: inFlight.length,
      recentCallCount,
    },
    dailyTrend,
    callStream,
    inFlight,
    quota: {
      fiveHour: makeQuotaItem(fiveHourRequests, config.quotas.fiveHourRequests),
      dailyRequests: makeQuotaItem(dailyRequests, config.quotas.dailyRequests),
      monthlyRequests: makeQuotaItem(monthlyRequests, config.quotas.monthlyRequests),
      dailyTokens: makeQuotaItem(dailyTokens, config.quotas.dailyTokens),
      monthlyCostUsd: makeQuotaItem(
        Math.round(monthlyCostUsd * 10000) / 10000,
        config.quotas.monthlyCostUsd
      ),
      pace: {
        requestsPerHour5h,
        projectedDailyRequests,
        estHoursToDailyCap,
      },
      rateLimitEvents: rateLimitEvents.slice(0, 20),
    },
    heatmaps: {
      daily: dailyList,
      hourlyMatrix,
      insights: {
        activeDays,
        totalDays: 84,
        currentStreakDays,
        avgDailyRequests: activeDays > 0 ? Math.round((total84Req / activeDays) * 10) / 10 : 0,
        peakDay,
        peakHourLabel,
      },
    },
    models,
    hooksSummary: {
      totalEvents: hooksData.totalEvents,
      activeSessions: inFlight.length,
      recentEvents: [...hooksData.events].slice(-25).reverse(),
    },
    processes,
    config,
  };
}

/**
 * Build complete v2 telemetry snapshot asynchronously (fetching live metadata & OS processes).
 * @param {{
 *   appDataDirs?: string[],
 *   dataDir?: string,
 *   activeConversationId?: string,
 *   scope?: 'current' | 'all',
 *   range?: 'session' | '24h' | '7d' | '30d' | 'all',
 *   enrich?: boolean,
 *   includeProcesses?: boolean,
 *   processOptions?: Record<string, unknown>,
 *   now?: Date,
 * }} options
 */
export async function buildTelemetrySnapshot(options = {}) {
  const [enricher, processes] = await Promise.all([
    options.enrich === false ? Promise.resolve({ available: false, byId: {} }) : fetchConversationMetadata(),
    options.includeProcesses === false ? Promise.resolve(null) : getProcessTelemetry(options.processOptions),
  ]);

  return buildTelemetrySnapshotSync({
    ...options,
    enricher,
    processes,
  });
}
