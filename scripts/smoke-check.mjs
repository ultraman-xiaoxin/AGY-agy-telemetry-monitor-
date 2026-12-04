/**
 * Read-only smoke check against local AGY brain transcripts and local processes.
 */
import { buildTelemetrySnapshot } from '../core/aggregator.mjs';

const snap = await buildTelemetrySnapshot({
  scope: 'all',
  range: 'all',
  enrich: false,
  includeProcesses: true,
});

console.log(JSON.stringify({
  generatedAt: snap.meta.generatedAt,
  conversationCount: snap.meta.conversationCount,
  activeConversationId: snap.meta.activeConversationId,
  kpis: snap.kpis,
  quota: snap.quota,
  callStreamCount: snap.callStream.length,
  inFlightCount: snap.inFlight.length,
  heatmapInsights: snap.heatmaps.insights,
  processSummary: snap.processes ? {
    processCount: snap.processes.processCount,
    totalMemoryMB: snap.processes.totalMemoryMB,
    proxyEnvCount: snap.processes.proxyEnv.entries.length,
  } : null,
}, null, 2));
