/**
 * Adaptive Intelligence Router.
 *
 * The router is only trustworthy if its refusals are as visible as its choices:
 * manual stays manual, a missing key excludes a candidate instead of being
 * papered over, and an unmeasured model is never promoted by a guess.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ExecutionStore } from '../execution/store';
import { MODEL_REGISTRY } from '../constants/model-registry';
import { DEFAULT_ROUTING_POLICY, type RoutingPolicy } from '../models/routing-policy';
import {
  extractRoutingRequirements,
  resolveRoute,
  summarizeExclusions,
  type RoutingRequirements,
} from '../models/router';
import { ModelObservationStore } from '../models/observation-store';
import { declareModelFacts } from '../models/passport';
import { routeKeyFor, type ModelObservation } from '../models/observation';
import type { ProviderId } from '../types/models';

const CANDIDATES = MODEL_REGISTRY.map((entry) => ({ providerId: entry.providerId, modelId: entry.id }));
const GEMINI_MODEL = MODEL_REGISTRY.find((entry) => entry.providerId === 'google')?.id ?? 'gemini-3.1-flash-lite';

function requirements(patch: Partial<Parameters<typeof extractRoutingRequirements>[0]> = {}): RoutingRequirements {
  return extractRoutingRequirements({ text: 'Summarise this note.', mode: 'chat', ...patch });
}

function policy(patch: Partial<RoutingPolicy> = {}): RoutingPolicy {
  return { ...DEFAULT_ROUTING_POLICY, mode: 'auto', ...patch };
}

describe('manual selection', () => {
  it('produces no routing decision at all', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy({ mode: 'manual' }),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
    });
    // Not "routed to the pinned model": manual is not a route, so nothing is recorded.
    expect(result.decision).toBeNull();
    expect(result.selected).toBeNull();
    expect(result.candidates).toEqual([]);
  });
});

describe('hard eligibility', () => {
  it('excludes a provider with no credential instead of substituting it', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy({ allowedProviders: ['openai'] }),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
    });
    const openai = result.candidates.filter((candidate) => candidate.providerId === 'openai');
    expect(openai.length).toBeGreaterThan(0);
    expect(openai.every((candidate) => candidate.exclusions.includes('no_credential'))).toBe(true);
    expect(result.selected).toBeNull();
    expect(result.decision?.selected).toBeNull();
  });

  it('only picks from providers whose key is present', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy(),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
    });
    expect(result.selected).not.toBeNull();
    expect(result.selected?.providerId).toBe('google');
  });

  it('keeps unknown availability unknown rather than declaring a candidate missing', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy(),
      // The tri-state matters: "we do not know" must not become "unavailable",
      // or every cold start silently falls back to one provider.
      credentials: { keyedProviders: null },
    });
    expect(result.candidates.every((candidate) => !candidate.exclusions.includes('no_credential'))).toBe(true);
    expect(result.selected).not.toBeNull();
  });

  it('refuses a keyless provider until its endpoint is confirmed', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy(),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
    });
    const ollama = result.candidates.filter((candidate) => candidate.providerId === 'ollama');
    if (ollama.length > 0) {
      expect(ollama.every((candidate) => candidate.exclusions.includes('keyless_endpoint_unverified'))).toBe(true);
      expect(result.selected?.providerId).not.toBe('ollama');
    }
  });

  it('honours the provider allow list', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy({ allowedProviders: ['google'] }),
      credentials: { keyedProviders: new Set<ProviderId>(['google', 'openai', 'anthropic']) },
    });
    expect(result.selected?.providerId).toBe('google');
    const others = result.candidates.filter((candidate) => candidate.providerId !== 'google');
    expect(others.every((candidate) => candidate.exclusions.includes('provider_not_allowed'))).toBe(true);
  });

  it('treats a request too large for every model as unroutable', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements({ estimatedInputTokens: 5_000_000, outputTokens: 4_000 }),
      policy: policy(),
      credentials: { keyedProviders: new Set<ProviderId>(['google', 'openai', 'anthropic']) },
    });
    expect(result.selected).toBeNull();
    expect(result.decision?.reason).toMatch(/no .*eligible|context|context/i);
  });

  it('requires tool support when the turn offers tools, and never assumes it', () => {
    const reqs = requirements({ toolCount: 6, agentMode: true });
    expect(reqs.requiresTools).toBe(true);

    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: reqs,
      policy: policy(),
      credentials: { keyedProviders: new Set<ProviderId>(['google', 'openai', 'anthropic']) },
    });
    for (const candidate of result.candidates.filter((entry) => entry.eligible)) {
      const capability = candidate.passport.capabilities.find((entry) => entry.key === 'tool_use');
      expect(capability?.value).not.toBe(false);
    }
  });

  it('requires vision only when the request actually carries an image', () => {
    expect(requirements({ hasImages: true }).requiresVision).toBe(true);
    expect(requirements().requiresVision).toBe(false);
  });

  it('respects a cost ceiling on the estimated request', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy({ maxEstimatedCostUsd: 0 }),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
    });
    for (const candidate of result.candidates.filter((entry) => entry.eligible)) {
      expect(candidate.estimatedRequestCostUsd ?? 0).toBe(0);
    }
  });
});

describe('preferences and explanation', () => {
  it('prefers evidenced success under quality_first', () => {
    const wire = declareModelFacts('google', GEMINI_MODEL).identity.wireId;
    const good: ModelObservation[] = Array.from({ length: 40 }, (_, index) => ({
      id: `obs-${index}`,
      userId: 'user_a',
      providerId: 'google',
      modelId: GEMINI_MODEL,
      wireModelId: wire,
      routeKey: routeKeyFor('google', wire),
      taskCategory: 'coding',
      operation: 'chat',
      status: 'ok',
      errorCategory: null,
      startedAt: 1_000 + index,
      endedAt: 2_000 + index,
      latencyMs: 800,
      ttftMs: 200,
      inputTokens: 500,
      outputTokens: 200,
      thinkingTokens: 0,
      cachedTokens: 0,
      estimatedCostUsd: 0.001,
      httpStatus: 200,
      routeDecisionId: null,
      invocationId: `inv-${index}`,
      toolCallOk: true,
      structuredOutputValid: true,
      verificationPassed: true,
    }));

    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements({ text: 'Fix this TypeScript bug in our API' }),
      policy: policy({ mode: 'quality_first' }),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
      observations: good,
    });

    expect(result.decision?.requirements.taskCategory).toBe('coding');
    expect(result.selected).not.toBeNull();
    expect(result.decision?.mode).toBe('quality_first');
    // The winner is the route that has evidence, and the record says why.
    expect(result.selected?.providerId).toBe('google');
    expect(result.decision?.reason.length).toBeGreaterThan(10);
  });

  it('explains exclusions in words a user can act on', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: [{ providerId: 'openai', modelId: MODEL_REGISTRY.find((entry) => entry.providerId === 'openai')!.id }],
      requirements: requirements(),
      policy: policy(),
      credentials: { keyedProviders: new Set<ProviderId>() },
    });
    const exclusions = summarizeExclusions(result.decision!);
    expect(exclusions.length).toBeGreaterThan(0);
    expect(exclusions[0].reasons.length).toBeGreaterThan(0);
    expect(exclusions[0].reasons.join(' ')).toMatch(/key|credential/i);
  });

  it('records the policy version and the requirements it decided from', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements({ toolCount: 2 }),
      policy: policy(),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
      jobId: 'job_123',
    });
    expect(result.decision?.policyVersion).toBeGreaterThanOrEqual(1);
    expect(result.decision?.jobId).toBe('job_123');
    expect(result.decision?.requirements.requiresTools).toBe(true);
    expect(result.decision?.candidates.length).toBeGreaterThan(0);
  });
});

describe('route decision persistence', () => {
  let dir: string;
  let execution: ExecutionStore;
  let store: ModelObservationStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-route-'));
    execution = new ExecutionStore(path.join(dir, 'kernel.db'));
    const handle = execution.durableHandle();
    store = new ModelObservationStore({ db: handle.db, tx: handle.tx });
  });

  afterEach(() => {
    try {
      execution.close();
    } catch {
      // already closed
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is saved once, scoped to its owner, and never silently rewritten', () => {
    const result = resolveRoute({
      userId: 'user_a',
      models: CANDIDATES,
      requirements: requirements(),
      policy: policy(),
      credentials: { keyedProviders: new Set<ProviderId>(['google']) },
      jobId: 'job_abc',
    });
    const decision = result.decision!;
    store.saveRouteDecision(decision);

    expect(store.getRouteDecision('user_a', decision.id)?.selected?.providerId).toBe('google');
    // Another account cannot read the decision, let alone inherit its model.
    expect(store.getRouteDecision('user_b', decision.id)).toBeNull();
    expect(store.listRouteDecisions('user_b')).toHaveLength(0);

    // Saving the same decision twice must not fork it.
    store.saveRouteDecision(decision);
    expect(store.listRouteDecisions('user_a')).toHaveLength(1);
  });
});
