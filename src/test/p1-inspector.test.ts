import { describe, expect, it } from 'vitest';
import { builtinProfile } from '../profiles/builtin';
import { resolveProfile } from '../profiles/resolve';
import { accountContext } from '../context/accounting';
import { aggregateUsage, buildInspectorView, filterTimeline, redactPreview, type ModelRequestUsage } from '../inspector/view';

const profile = resolveProfile({ profile: builtinProfile('build')!, policy: { maxAuthority: 'workspace_write' } });

const context = accountContext({
  sessionId: 's1', branchId: 'b1', leafId: 'm1', epoch: 1, modelKey: 'openai/gpt-6-astra',
  limits: { inputTokens: 100_000, outputTokens: 8_000, contextTokens: 100_000 },
  sources: [
    { id: 'sys', kind: 'system', tokens: 2_000, method: 'estimated' },
    { id: 'hist', kind: 'history', tokens: 8_000, method: 'estimated' },
  ],
  reserveTokens: 8_000, safetyFraction: 0,
  promptFingerprint: 'p', toolsetFingerprint: 't',
});

const usage: ModelRequestUsage[] = [
  { requestId: 'r1', usage: { inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 4_000 }, durationMs: 900, retries: 0, modelKey: 'openai/gpt-6-astra', costUsd: 0.02, costExact: true },
  { requestId: 'r1', usage: { inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 4_000 }, durationMs: 900, retries: 0, modelKey: 'openai/gpt-6-astra', costUsd: 0.02, costExact: true },
  { requestId: 'r2', usage: { inputTokens: 2_000, outputTokens: 200 }, durationMs: 300, retries: 1, modelKey: 'openai/gpt-6-astra', costUsd: 0.01, costExact: false },
];

describe('inspector', () => {
  it('counts each request once and keeps cache reads separate from input', () => {
    const totals = aggregateUsage(usage);
    expect(totals.requests).toBe(2);
    expect(totals.inputTokens).toBe(12_000);
    expect(totals.cacheReadTokens).toBe(4_000);
    expect(totals.retries).toBe(1);
    expect(totals.costExact).toBe(false);
  });

  it('builds a compact and advanced view from the shared records', () => {
    const view = buildInspectorView({
      sessionId: 's1', branchId: 'b1', branchName: 'Main',
      workspace: { mode: 'isolated', revision: 'rev-7' },
      profile,
      route: { requested: 'auto', physical: 'openai/gpt-6-astra', providerId: 'openai', modelId: 'gpt-6-astra', reason: 'task needs tools and long context' },
      context, usage,
      tools: [{ callId: 'c1', toolName: 'read_file', outcome: 'ok' }],
      events: [
        { id: 'e2', at: 20, kind: 'tool', summary: 'read_file ok' },
        { id: 'e1', at: 10, kind: 'profile', summary: 'Build profile selected' },
      ],
      priceCatalogVersion: '2026-12-01',
    }, 2);
    expect(view.compact.title).toContain('Build');
    expect(view.compact.subtitle).toContain('isolated workspace');
    expect(view.compact.queuedSteering).toBe(2);
    expect(view.timeline.map((event) => event.id)).toEqual(['e1', 'e2']);
    expect(view.advanced.usage.requests).toBe(2);
    expect(view.advanced.priceCatalogVersion).toBe('2026-12-01');
  });

  it('redacts credential-shaped text in an opt-in preview', () => {
    const result = redactPreview('key sk-abcdefghijklmnopqrstuvwx and Authorization: Bearer abcdefghijklmnop');
    expect(result.text).not.toContain('sk-abcdefghijklmnop');
    expect(result.redactions).toBeGreaterThanOrEqual(2);
  });

  it('filters a long timeline without changing order', () => {
    const events = [
      { id: 'a', at: 1, kind: 'tool' as const, summary: 'read_file' },
      { id: 'b', at: 2, kind: 'error' as const, summary: 'provider timeout' },
      { id: 'c', at: 3, kind: 'tool' as const, summary: 'write_file' },
    ];
    expect(filterTimeline(events, { kinds: ['tool'], search: 'write', limit: 5 }).map((event) => event.id)).toEqual(['c']);
  });
});
