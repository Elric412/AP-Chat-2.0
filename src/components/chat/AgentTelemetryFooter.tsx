import React, { useMemo } from 'react';
import { useAppStore } from '../../store';
import { formatTokenCount } from '../../lib/format';
import { sumCacheMetrics, type CacheUsageSample } from '../../lib/cache-metrics';
import styles from './AgentTelemetryFooter.module.css';

/**
 * Execution metrics for the active branch.
 *
 * Every number here comes from what actually happened: token counts reported by
 * the provider, latencies measured around the request, and cache totals the
 * provider reported. When a metric has no data the footer shows "—" rather than
 * a plausible-looking default; inventing "99.7% cache hit" or a clamped TTFT is
 * worse than admitting the number is unknown.
 */
export function AgentTelemetryFooter(): JSX.Element {
  const getActiveBranchMessages = useAppStore((s) => s.getActiveBranchMessages);
  const messages = getActiveBranchMessages();

  const stats = useMemo(() => {
    let turns = 0;
    let steps = 0;
    let totalLatency = 0;
    let totalOutputTokens = 0;
    let toolCallCount = 0;
    const cacheSamples: CacheUsageSample[] = [];

    for (const msg of messages) {
      if (msg.role === 'user') turns += 1;
      if (msg.role !== 'assistant') continue;

      steps += 1 + (msg.toolCalls?.length || 0);
      if (msg.thinkingContent) steps += 1;
      totalLatency += msg.latency || 0;
      totalOutputTokens += msg.tokenCounts?.output || 0;
      toolCallCount += msg.toolCalls?.length || 0;

      // Provider-reported cache figures win; the message counters are the
      // fallback for runs whose providers do not split cached input out.
      const reported = msg.metadata?.cache;
      const inputTokens = reported?.inputTokens ?? msg.tokenCounts?.input ?? 0;
      const cachedTokens = reported?.cachedTokens ?? msg.tokenCounts?.cached ?? 0;
      if (inputTokens > 0) cacheSamples.push({ inputTokens, cachedTokens });
    }

    const turnsCount = Math.max(turns, 1);
    const llmSeconds = totalLatency / 1000;
    const llmMin = Math.floor(llmSeconds / 60);
    const llmSec = Math.round(llmSeconds % 60);
    const llmTimeStr = totalLatency > 0
      ? (llmMin > 0 ? `${llmMin}m${llmSec}s` : `${llmSec}s`)
      : '—';

    const cache = sumCacheMetrics(cacheSamples);
    const hasCacheData = cacheSamples.length > 0;
    const hasOutputRate = totalLatency > 0 && totalOutputTokens > 0;

    return {
      turnsCount,
      stepsCount: Math.max(steps, turnsCount),
      toolCallCount,
      llmTimeStr,
      avgLatency: totalLatency > 0 ? `${(totalLatency / (turns || 1) / 1000).toFixed(1)}s` : '—',
      tokPerSec: hasOutputRate ? String(Math.round(totalOutputTokens / (totalLatency / 1000))) : '—',
      cacheHitPct: hasCacheData ? (cache.hitRatio * 100).toFixed(1) : '—',
      cachedTokens: hasCacheData && cache.cachedTokens > 0 ? formatTokenCount(cache.cachedTokens) : '—',
      inputTokenStr: hasCacheData && cache.inputTokens > 0 ? formatTokenCount(cache.inputTokens) : '—',
    };
  }, [messages]);

  return (
    <div className={styles.telemetryFooter} role="status" aria-label="Execution metrics">
      <span className={styles.metricSegment}>
        <span className={styles.metricVal}>{stats.turnsCount}</span> turns · <span className={styles.metricVal}>{stats.stepsCount}</span> steps
      </span>
      <span className={styles.metricDivider}>|</span>
      <span className={styles.metricSegment}>
        LLM <span className={styles.metricVal}>{stats.llmTimeStr}</span> · <span className={styles.metricVal}>{stats.toolCallCount}</span> tool calls
      </span>
      <span className={styles.metricDivider}>|</span>
      <span className={styles.metricSegment}>
        avg <span className={styles.metricVal}>{stats.avgLatency}</span> · <span className={styles.metricVal}>{stats.tokPerSec}</span> tok/s
      </span>
      <span className={styles.metricDivider}>|</span>
      <span className={styles.metricSegment}>
        Cache hit <span className={styles.metricVal}>{stats.cacheHitPct}{stats.cacheHitPct === '—' ? '' : '%'}</span> · <span className={styles.metricVal}>{stats.cachedTokens}</span> cached
      </span>
      <span className={styles.metricDivider}>|</span>
      <span className={styles.metricSegment}>
        Input <span className={styles.metricVal}>{stats.inputTokenStr}</span>
      </span>
    </div>
  );
}
