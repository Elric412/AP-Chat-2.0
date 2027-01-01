/**
 * Model Passport.
 *
 * Shows one provider/model route as three separate kinds of claim: what the
 * registry declares, what has actually been verified, and what has been measured.
 * The separation is the feature — a declared capability is not evidence, and an
 * unmeasured route says "no measurements" instead of showing a zero score.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Check, Compass, Gauge, Loader2, RefreshCw, X } from 'lucide-react';
import { MODEL_REGISTRY, findModel } from '../../constants/model-registry';
import type { ProviderId } from '../../types/models';
import { apiClient } from '../../lib/api-client';
import styles from './ModelPassportPanel.module.css';

interface Provenance {
  sourceType?: string;
  sourceId?: string;
  sampleCount?: number;
  observedAt?: number | null;
  method?: string;
  confidence?: number;
}

interface PassportCapability {
  key: string;
  label?: string;
  value: boolean | null;
  status: string;
  provenance?: Provenance;
}

interface ObservedMetrics {
  invocations?: number;
  successes?: number;
  failures?: number;
  successRate?: number;
  successRateLowerBound?: number;
  rateLimited?: number;
  timeouts?: number;
  medianLatencyMs?: number | null;
  p95LatencyMs?: number | null;
  medianTtftMs?: number | null;
  estimatedCostUsd?: number;
  toolCallSuccessRate?: number | null;
  structuredOutputValidityRate?: number | null;
  verificationPassRate?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  confidence?: number;
  lastObservedAt?: number | null;
}

interface Passport {
  schemaVersion: number;
  identity: {
    canonicalId: string;
    providerId: string;
    wireId: string;
    routeKey: string;
    displayName: string;
    family: string | null;
    registryKnown: boolean;
    snapshot: string | null;
  };
  declared: {
    contextWindow: number | null;
    maxOutputTokens: number | null;
    pricing: { inputPerMillionTokens?: number; outputPerMillionTokens?: number } | null;
    inputModalities: string[];
    outputModalities: string[];
    streaming: boolean | null;
    toolUse: boolean | null;
    structuredOutput: boolean | null;
    thinking: boolean | null;
    caching: boolean | null;
    deprecated: boolean;
    knownIssues: string[];
  };
  capabilities: PassportCapability[];
  observed: ObservedMetrics | null;
  evidence: string;
  limitations: string[];
  freshness: { lastObservedAt: number | null; staleAfterMs: number; stale: boolean };
}

interface PassportResponse {
  passport: Passport;
  registryId: string | null;
  wireId: string;
  telemetryEnabled: boolean;
}

interface RoutePreview {
  selected: { providerId: string; modelId: string } | null;
  explanation: string;
  candidates: Array<{ providerId: string; modelId: string; displayName: string; total: number; evidence: string }>;
  excluded: Array<{ providerId: string; modelId: string; reasons: string[] }>;
  requirements?: { taskCategory: string; requiresTools: boolean; requiresVision: boolean; estimatedInputTokens: number };
}

function headers(): Record<string, string> {
  return { 'Content-Type': 'application/json', ...apiClient.getAuthHeaders() };
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...headers(), ...(init?.headers ?? {}) } });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as unknown) : {};
  if (!response.ok) {
    const body = data as { error?: { message?: string } | string };
    throw new Error(typeof body.error === 'string' ? body.error : body.error?.message ?? `HTTP ${response.status}`);
  }
  return data as T;
}

function pct(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${Math.round(value * 100)}%`;
}

function ms(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value < 1_000) return `${Math.round(value)}ms`;
  return `${(value / 1_000).toFixed(1)}s`;
}

function ago(at: number | null | undefined): string {
  if (!at) return 'never';
  const days = Math.floor((Date.now() - at) / 86_400_000);
  if (days <= 0) return 'today';
  return days === 1 ? 'yesterday' : `${days}d ago`;
}

function statusTone(status: string): string {
  if (status === 'verified') return 'done';
  if (status === 'declared') return 'idle';
  if (status === 'observed') return 'active';
  if (status === 'unsupported') return 'failed';
  if (status === 'stale') return 'waiting';
  return 'idle';
}

const PROVIDERS: ProviderId[] = [...new Set(MODEL_REGISTRY.map((entry) => entry.providerId))];

export function ModelPassportPanel() {
  const [providerId, setProviderId] = useState<ProviderId>(PROVIDERS[0] ?? ('google' as ProviderId));
  const [models, setModels] = useState(() => MODEL_REGISTRY.filter((entry) => entry.providerId === PROVIDERS[0]));
  const [modelId, setModelId] = useState(() => models[0]?.id ?? '');

  const [data, setData] = useState<PassportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [savingTelemetry, setSavingTelemetry] = useState(false);

  const [routeText, setRouteText] = useState('Fix the failing TypeScript test in our API client');
  const [routeMode, setRouteMode] = useState('auto');
  const [preview, setPreview] = useState<RoutePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    const next = MODEL_REGISTRY.filter((entry) => entry.providerId === providerId);
    setModels(next);
    if (!next.some((entry) => entry.id === modelId)) setModelId(next[0]?.id ?? '');
  }, [providerId, modelId]);

  const load = useCallback(async () => {
    if (!modelId) return;
    setLoading(true);
    try {
      const next = await json<PassportResponse>(
        `/api/models/passports/${encodeURIComponent(providerId)}/${encodeURIComponent(modelId)}`,
      );
      setData(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the Passport.');
    } finally {
      setLoading(false);
    }
  }, [providerId, modelId]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleTelemetry = async () => {
    if (!data) return;
    setSavingTelemetry(true);
    try {
      const next = await json<{ settings: { enabled: boolean } }>('/api/models/telemetry', {
        method: 'PUT',
        body: JSON.stringify({ enabled: !data.telemetryEnabled }),
      });
      setData({ ...data, telemetryEnabled: next.settings.enabled });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the telemetry setting.');
    } finally {
      setSavingTelemetry(false);
    }
  };

  const runPreview = async () => {
    setPreviewError(null);
    try {
      const result = await json<RoutePreview>('/api/models/routing/preview', {
        method: 'POST',
        body: JSON.stringify({ text: routeText, mode: 'chat', toolCount: 0, policy: { mode: routeMode } }),
      });
      setPreview(result);
    } catch (err) {
      setPreview(null);
      setPreviewError(err instanceof Error ? err.message : 'Preview failed.');
    }
  };

  const passport = data?.passport;
  const observed = passport?.observed ?? null;
  const declared = passport?.declared;
  const registryName = useMemo(() => (modelId ? findModel(modelId)?.displayName ?? modelId : ''), [modelId]);

  return (
    <div className={styles.wrap}>
      <div className={styles.head}>
        <div>
          <h3 className={styles.title}>
            <Gauge size={15} /> Model Passport
          </h3>
          <p className={styles.subtitle}>
            What a route declares, what has been verified, and what it has actually done for this account.
          </p>
        </div>
        <button type="button" className={styles.ghost} onClick={() => void load()} aria-label="Reload passport">
          {loading ? <Loader2 size={14} className={styles.spin} /> : <RefreshCw size={14} />}
        </button>
      </div>

      <div className={styles.selectors}>
        <label>
          <span>Provider</span>
          <select value={providerId} onChange={(event) => setProviderId(event.target.value as ProviderId)}>
            {PROVIDERS.map((provider) => (
              <option key={provider} value={provider}>
                {provider}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Model</span>
          <select value={modelId} onChange={(event) => setModelId(event.target.value)}>
            {models.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.displayName}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && <p className={styles.error}>{error}</p>}

      {passport && (
        <>
          <div className={styles.identity}>
            <strong>{registryName}</strong>
            <span className={styles.mono}>{passport.identity.wireId}</span>
            <span className={styles.mono}>{passport.identity.routeKey}</span>
            {!passport.identity.registryKnown && (
              <span className={styles.chip} data-tone="failed">
                not in the registry
              </span>
            )}
            {passport.freshness.stale && (
              <span className={styles.chip} data-tone="waiting">
                observations are stale
              </span>
            )}
          </div>

          <div className={styles.columns}>
            <section className={styles.card}>
              <h4>Declared</h4>
              <dl className={styles.facts}>
                <div>
                  <dt>Context window</dt>
                  <dd>{declared?.contextWindow ? declared.contextWindow.toLocaleString() : 'unknown'}</dd>
                </div>
                <div>
                  <dt>Max output</dt>
                  <dd>{declared?.maxOutputTokens ? declared.maxOutputTokens.toLocaleString() : 'unknown'}</dd>
                </div>
                <div>
                  <dt>Input</dt>
                  <dd>{declared?.inputModalities.join(', ') || 'unknown'}</dd>
                </div>
                <div>
                  <dt>Pricing / 1M</dt>
                  <dd>
                    {declared?.pricing
                      ? `$${declared.pricing.inputPerMillionTokens ?? 0} in · $${declared.pricing.outputPerMillionTokens ?? 0} out`
                      : 'not declared'}
                  </dd>
                </div>
                <div>
                  <dt>Tools · JSON · thinking</dt>
                  <dd>
                    {[declared?.toolUse, declared?.structuredOutput, declared?.thinking]
                      .map((value) => (value === null || value === undefined ? '?' : value ? 'yes' : 'no'))
                      .join(' · ')}
                  </dd>
                </div>
              </dl>
              <p className={styles.note}>Declared facts come from the model registry. They are not a test result.</p>
            </section>

            <section className={styles.card}>
              <h4>Observed</h4>
              {observed && (observed.invocations ?? 0) > 0 ? (
                <>
                  <dl className={styles.facts}>
                    <div>
                      <dt>Invocations</dt>
                      <dd>{observed.invocations}</dd>
                    </div>
                    <div>
                      <dt>Success (lower bound)</dt>
                      <dd>
                        {pct(observed.successRateLowerBound)} of {pct(observed.successRate)} observed
                      </dd>
                    </div>
                    <div>
                      <dt>Latency p50 / p95</dt>
                      <dd>
                        {ms(observed.medianLatencyMs)} / {ms(observed.p95LatencyMs)}
                      </dd>
                    </div>
                    <div>
                      <dt>First token</dt>
                      <dd>{ms(observed.medianTtftMs)}</dd>
                    </div>
                    <div>
                      <dt>Rate limited · timeouts</dt>
                      <dd>
                        {observed.rateLimited ?? 0} · {observed.timeouts ?? 0}
                      </dd>
                    </div>
                    <div>
                      <dt>Estimated cost</dt>
                      <dd>${(observed.estimatedCostUsd ?? 0).toFixed(4)}</dd>
                    </div>
                  </dl>
                  <p className={styles.note}>
                    Evidence {passport.evidence} · last measured {ago(passport.freshness.lastObservedAt)}. Success rate is the Wilson lower bound, so a
                    handful of calls never reads as a perfect record.
                  </p>
                </>
              ) : (
                <p className={styles.note}>
                  No measurements for this route yet. Nothing is inferred: an unmeasured model is not a bad one, and the router treats it as
                  unevidenced rather than zero.
                </p>
              )}
              <div className={styles.telemetryRow}>
                <button type="button" className={styles.ghost} disabled={savingTelemetry} onClick={() => void toggleTelemetry()}>
                  {data?.telemetryEnabled ? 'Turn off measurement' : 'Turn on measurement'}
                </button>
                <span className={styles.note}>
                  {data?.telemetryEnabled
                    ? 'Invocations of this account are measured for routing evidence.'
                    : 'Measurement is off. Turning it off deletes what was already recorded.'}
                </span>
              </div>
            </section>
          </div>

          <section className={styles.card}>
            <h4>Capabilities</h4>
            <ul className={styles.capabilities}>
              {passport.capabilities.map((capability) => (
                <li key={capability.key}>
                  <span className={styles.capName}>{capability.label ?? capability.key.replace(/_/g, ' ')}</span>
                  <span className={styles.chip} data-tone={statusTone(capability.status)}>
                    {capability.status}
                  </span>
                  <span className={styles.mono}>
                    {capability.value === null ? 'unverified' : capability.value ? 'supported' : 'not supported'}
                  </span>
                  <span className={styles.capProvenance}>
                    {capability.provenance?.sourceType ?? 'registry'}
                    {capability.provenance?.sampleCount ? ` · ${capability.provenance.sampleCount} samples` : ''}
                  </span>
                </li>
              ))}
            </ul>
            {passport.limitations.length > 0 && (
              <ul className={styles.limitations}>
                {passport.limitations.map((limitation) => (
                  <li key={limitation}>
                    <AlertCircle size={12} /> {limitation}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.card}>
            <h4>
              <Compass size={14} /> Routing preview
            </h4>
            <p className={styles.note}>
              Runs the same eligibility and scoring pipeline the router uses, without sending anything to a provider and without recording a
              decision.
            </p>
            <textarea
              value={routeText}
              rows={2}
              onChange={(event) => setRouteText(event.target.value)}
              className={styles.textarea}
            />
            <div className={styles.selectors}>
              <label>
                <span>Policy</span>
                <select value={routeMode} onChange={(event) => setRouteMode(event.target.value)}>
                  <option value="auto">Auto</option>
                  <option value="quality_first">Quality first</option>
                  <option value="balanced">Balanced</option>
                  <option value="cost_first">Cost first</option>
                  <option value="latency_first">Latency first</option>
                  <option value="manual">Manual (no routing)</option>
                </select>
              </label>
              <button type="button" className={styles.primary} onClick={() => void runPreview()}>
                Preview
              </button>
            </div>
            {previewError && <p className={styles.error}>{previewError}</p>}
            {preview && (
              <div className={styles.preview}>
                <p className={styles.previewReason}>
                  {preview.selected ? (
                    <>
                      <Check size={13} /> <strong>{preview.selected.modelId}</strong> via {preview.selected.providerId}
                    </>
                  ) : (
                    <>
                      <X size={13} /> No eligible model under this policy
                    </>
                  )}
                </p>
                <p className={styles.note}>{preview.explanation}</p>
                {preview.requirements && (
                  <p className={styles.note}>
                    Category {preview.requirements.taskCategory} · tools {preview.requirements.requiresTools ? 'required' : 'not required'} · ~
                    {preview.requirements.estimatedInputTokens.toLocaleString()} input tokens
                  </p>
                )}
                {preview.candidates.length > 0 && (
                  <ol className={styles.ranking}>
                    {preview.candidates.slice(0, 5).map((candidate) => (
                      <li key={`${candidate.providerId}:${candidate.modelId}`}>
                        <span>{candidate.displayName}</span>
                        <span className={styles.mono}>{candidate.total.toFixed(3)}</span>
                        <span className={styles.chip} data-tone="idle">
                          {candidate.evidence} evidence
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
                {preview.excluded.length > 0 && (
                  <details className={styles.excluded}>
                    <summary>{preview.excluded.length} excluded</summary>
                    <ul>
                      {preview.excluded.slice(0, 8).map((candidate) => (
                        <li key={`${candidate.providerId}:${candidate.modelId}`}>
                          <span>{candidate.modelId}</span>
                          <span className={styles.mono}>{candidate.reasons.join(', ')}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
