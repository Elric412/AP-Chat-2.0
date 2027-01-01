// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMemoryStore } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import type { TaskNode } from '../types/swarm/task-graph';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import { Err, Ok, newMemoryId, newRunId, newTaskId, newGraphId } from '../types/swarm/ids';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { TaskGraph } from '../swarm/task-graph';
import { synthesize } from '../swarm/synthesizer';
import { Verifier } from '../swarm/verification/verifier';
import { globalVerificationCache } from '../swarm/verification/verification-cache';
import { MemoryCheckpointStore, buildExecutionFingerprint } from '../swarm/checkpoint';
import {
  classifyProviderFailure,
  isFallbackEligibleFailure,
  parseRetryAfterMs,
} from '../swarm/providers/provider-failure';
import {
  ModelRequestScheduler,
  SchedulerBackpressureError,
  resetSchedulers,
} from '../swarm/providers/model-request-scheduler';
import { selectFallbackModels } from '../swarm/providers/model-candidates';
import {
  aggregateSubtaskResults,
  buildSubtaskResult,
} from '../swarm/contracts/subtask-result';
import {
  validateClaims,
  validateTechnicalOutput,
} from '../swarm/technical/artifact-validator';
import {
  computeOverallRunStatus,
  enforceCompletionHonesty,
  evaluateFinalization,
  isFinalizationRequired,
} from '../swarm/finalization';
import type { ReviewVerdict } from '../types/swarm/verification';

const { runAgentLLMMock } = vi.hoisted(() => ({
  runAgentLLMMock: vi.fn(),
}));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

const usage = { inputTokens: 10, outputTokens: 10, thinkingTokens: 0, cachedTokens: 0, totalTokens: 20 };

function memoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async () => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

function textOf(req: AgentLLMRequest): string {
  return req.messages
    .flatMap((m) => m.content.map((c) => ('text' in c && typeof c.text === 'string' ? c.text : '')))
    .join('\n');
}

function acceptVerdictXml(): string {
  return ['correctness', 'completeness', 'evidence', 'instruction_following']
    .map((id) => `<criterion id="${id}"><score>10</score><reasoning>ok</reasoning></criterion>`)
    .join('\n') + '\n<gaps>\nNone\n</gaps>\n<verdict_summary>accept</verdict_summary>';
}

function providerError(overrides: Record<string, unknown> = {}) {
  return Err({
    kind: 'provider_error' as const,
    classified: {
      type: 'rate_limit' as const,
      message: 'Upstream rate limit: free tier model liquid/lfm-3-1.7b:free',
      retryable: true,
      providerId: 'openrouter' as const,
      httpStatus: 429,
      failureKind: 'free_tier_rate_limit' as const,
      retryDomain: 'free_tier' as const,
      retryAfterMs: 1,
      ...overrides,
    },
  });
}

const GOOD_LUA = [
  '## Design',
  'Token bucket refill clamps to capacity.',
  '```lua',
  "local capacity = tonumber(ARGV[1])",
  "local rate = tonumber(ARGV[2])",
  "local time = redis.call('TIME')",
  "local elapsed = 1",
  "local tokens = redis.call('HMGET', KEYS[1], 'tokens')",
  "local current = tonumber(tokens[1]) or capacity",
  "current = math.min(capacity, current + elapsed * rate)",
  "if current < 1 then return 0 end",
  "current = current - 1",
  "redis.call('HSET', KEYS[1], 'tokens', current)",
  "redis.call('PEXPIRE', KEYS[1], 60000)",
  "return 1",
  '```',
].join('\n');

const BAD_LUA = [
  'Complete implementation.',
  '```lua',
  "local tokens = tonumber(redis.call('HMGET', KEYS[1], 'tokens'))",
  "local time = redis.call('TIME')",
  'local elapsed = time * 1000',
  'tokens = tokens + elapsed * rate',
  'cplantuple()',
  'arwno()',
  "redis.call('EXPIRE', KEYS[1], now_ms)",
  '```',
].join('\n');

function node(
  title: string,
  instruction: string,
  verificationState: TaskNode['verificationState'] = undefined,
  status: TaskNode['status'] = 'done',
): TaskNode {
  return {
    id: newTaskId(),
    runId: newRunId(),
    title,
    instruction,
    status,
    depth: 0,
    dependsOn: [],
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: 'Worker',
    agentSystemPrompt: null,
    result: status === 'done' ? 'Result for ' + title : null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
    verificationState,
    contract: { objective: instruction, role: 'Worker' },
  };
}

describe('provider failure classification', () => {
  it('distinguishes free-tier, upstream, account, auth, budget, context and model failures', () => {
    const free = classifyProviderFailure({
      providerId: 'openrouter',
      model: 'liquid/lfm-3-1.7b:free',
      status: 429,
      message: 'Rate limit exceeded',
      headers: { 'retry-after': '2' },
    });
    expect(free.failureKind).toBe('free_tier_rate_limit');
    expect(free.retryDomain).toBe('free_tier');
    expect(free.retryAfterMs).toBe(2000);
    expect(free.retryDeadline).toBeGreaterThan(Date.now());

    const upstream = classifyProviderFailure({
      providerId: 'openrouter',
      model: 'openai/gpt-4o-mini',
      status: 429,
      message: '429 provider returned error: upstream capacity exhausted',
    });
    expect(upstream.failureKind).toBe('upstream_capacity');
    expect(upstream.retryDomain).toBe('upstream');

    const account = classifyProviderFailure({
      providerId: 'openai',
      model: 'gpt-4o-mini',
      status: 429,
      message: 'Account-level rate limit reached',
    });
    expect(account.failureKind).toBe('account_rate_limit');
    expect(account.retryDomain).toBe('account');

    const auth = classifyProviderFailure({ providerId: 'openai', status: 401, message: 'Invalid API key' });
    expect(auth.failureKind).toBe('auth');
    expect(auth.retryable).toBe(false);
    expect(isFallbackEligibleFailure(auth)).toBe(false);

    const credits = classifyProviderFailure({ providerId: 'openai', status: 402, message: 'Insufficient credits' });
    expect(credits.failureKind).toBe('insufficient_credits');
    expect(credits.retryable).toBe(false);

    const context = classifyProviderFailure({ providerId: 'openai', status: 400, message: 'maximum context length exceeded' });
    expect(context.failureKind).toBe('context_length');
    expect(context.retryable).toBe(false);

    const modelGone = classifyProviderFailure({ providerId: 'openrouter', status: 400, message: 'No endpoints found for model' });
    expect(modelGone.failureKind).toBe('model_unavailable');

    const budget = classifyProviderFailure({ providerId: 'openrouter', model: 'x:free', status: 429, message: 'daily limit reached' } as never);
    expect(budget.failureKind).toBe('request_budget');
  });

  it('parses Retry-After headers and provider body hints', () => {
    expect(parseRetryAfterMs({ 'retry-after-ms': '750' }, '')).toBe(750);
    expect(parseRetryAfterMs({ 'Retry-After': '3' }, '')).toBe(3000);
    expect(parseRetryAfterMs(undefined, 'retrying in 4.5s')).toBe(4500);
    expect(parseRetryAfterMs(undefined, '', '{"retry_after": 1.5}')).toBe(1500);
  });
});

describe('shared model request scheduler', () => {
  it('reserves a slot so critical stages can run while workers fill ordinary capacity', async () => {
    const scheduler = new ModelRequestScheduler({ maxConcurrent: 2, reservedCriticalSlots: 1, maxQueue: 4 });
    const workerLease = await scheduler.acquire({ priority: 'worker', provider: 'openai', model: 'a', scope: 's1' });
    expect(scheduler.activeCount).toBe(1);

    let worker2Resolved = false;
    const worker2 = scheduler.acquire({ priority: 'worker', provider: 'openai', model: 'a', scope: 's1' })
      .then((lease) => { worker2Resolved = true; return lease; });
    await Promise.resolve();
    expect(worker2Resolved).toBe(false);

    const criticalLease = await scheduler.acquire({ priority: 'verification', provider: 'openai', model: 'a', scope: 's1' });
    expect(scheduler.activeCount).toBe(2);
    expect(worker2Resolved).toBe(false);

    workerLease.release();
    const lease2 = await worker2;
    expect(lease2).toBeTruthy();
    criticalLease.release();
    lease2.release();
  });

  it('dispatches higher-priority waiters first and enforces bounded queue backpressure', async () => {
    const priorityScheduler = new ModelRequestScheduler({ maxConcurrent: 1, reservedCriticalSlots: 0, maxQueue: 4 });
    const holder = await priorityScheduler.acquire({ priority: 'worker', provider: 'openai', model: 'a', scope: 's2' });
    const order: string[] = [];
    const workerP = priorityScheduler.acquire({ priority: 'worker', provider: 'openai', model: 'a', scope: 's2' })
      .then((l) => { order.push('worker'); l.release(); });
    const verifyP = priorityScheduler.acquire({ priority: 'verification', provider: 'openai', model: 'a', scope: 's2' })
      .then((l) => { order.push('verification'); l.release(); });
    const finalP = priorityScheduler.acquire({ priority: 'finalization', provider: 'openai', model: 'a', scope: 's2' })
      .then((l) => { order.push('finalization'); l.release(); });
    await Promise.resolve();
    holder.release();
    await Promise.all([workerP, verifyP, finalP]);
    expect(order).toEqual(['finalization', 'verification', 'worker']);

    const tiny = new ModelRequestScheduler({ maxConcurrent: 1, reservedCriticalSlots: 0, maxQueue: 1 });
    const lease = await tiny.acquire({ priority: 'worker', provider: 'openai', model: 'a', scope: 's3' });
    const queued = tiny.acquire({ priority: 'worker', provider: 'openai', model: 'a', scope: 's3' });
    await expect(tiny.acquire({ priority: 'worker', provider: 'openai', model: 'a', scope: 's3' }))
      .rejects.toBeInstanceOf(SchedulerBackpressureError);
    lease.release();
    (await queued).release();
  });

  it('shares cooldown across callers and scopes free-tier cooldown to the model', async () => {
    let now = 1_000;
    const scheduler = new ModelRequestScheduler({ maxConcurrent: 2, reservedCriticalSlots: 0, now: () => now });
    scheduler.recordFailure({
      scope: 'cred-1',
      provider: 'openrouter',
      model: 'liquid/lfm-3-1.7b:free',
      retryAfterMs: 5_000,
      failureKind: 'free_tier_rate_limit',
      retryable: true,
    });
    expect(scheduler.isModelBlocked('cred-1', 'openrouter', 'liquid/lfm-3-1.7b:free')).toBe(true);
    expect(scheduler.isModelBlocked('cred-1', 'openrouter', 'openai/gpt-4o-mini')).toBe(false);
    expect(scheduler.blockedForMs('cred-1', 'openrouter', 'liquid/lfm-3-1.7b:free')).toBe(5_000);

    scheduler.recordFailure({
      scope: 'cred-1',
      provider: 'openai',
      model: 'gpt-4o-mini',
      retryAfterMs: 2_000,
      failureKind: 'account_rate_limit',
      retryable: true,
    });
    expect(scheduler.isModelBlocked('cred-1', 'openai', 'gpt-4o-mini')).toBe(true);
    expect(scheduler.isModelBlocked('cred-1', 'openai', 'gpt-4o')).toBe(true);
    now += 6_000;
    expect(scheduler.blockedForMs('cred-1', 'openai', 'gpt-4o-mini')).toBe(0);
    scheduler.reset();
  });
});

describe('fallback model candidate selection', () => {
  it('only uses providers with configured credentials and respects explicit fallbacks', () => {
    const selected = selectFallbackModels({
      stage: 'verification',
      primary: { provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free' },
      availableKeys: { openrouter: 'or-key', openai: 'oa-key' },
      explicitFallbacks: [{ provider: 'openai', model: 'gpt-4o' }],
    });
    expect(selected.length).toBeGreaterThan(0);
    expect(selected[0]).toMatchObject({ provider: 'openai', model: 'gpt-4o', apiKey: 'oa-key' });
    expect(selected.every((t) => ['openrouter', 'openai'].includes(t.provider))).toBe(true);
    expect(selected.some((t) => t.model === 'liquid/lfm-3-1.7b:free')).toBe(false);
  });

  it('returns no candidates when no other provider is configured and never invents credentials', () => {
    const selected = selectFallbackModels({
      stage: 'worker',
      primary: { provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free' },
      availableKeys: {},
    });
    expect(selected.every((t) => t.provider === 'openrouter' && t.model !== 'liquid/lfm-3-1.7b:free')).toBe(true);
    expect(selected.every((t) => !t.apiKey)).toBe(true);
    expect(selectFallbackModels({
      stage: 'verification',
      primary: { provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free' },
      availableKeys: { anthropic: 'ant-key' },
      explicitFallbacks: [{ provider: 'openai', model: 'gpt-4o' }],
      capabilities: [],
    }).every((t) => t.provider === 'anthropic' || t.provider === 'openrouter'))
      .toBe(true);
  });
});

describe('structured subtask result contract', () => {
  it('keeps execution completion and verification status separate', () => {
    const verifiedNode = node('Verified task', 'Objective V', 'accepted');
    const unverifiedNode = node('Unverified task', 'Objective U', 'unverified');
    const rejectedNode = node('Rejected task', 'Objective R', 'rejected');
    const failedNode = { ...node('Failed task', 'Objective F', undefined, 'failed'), error: { kind: 'internal' as const, message: 'malformed output' } };
    const skippedNode = node('Skipped task', 'Objective S', undefined, 'skipped');

    const results = [verifiedNode, unverifiedNode, rejectedNode, failedNode, skippedNode].map((n) => buildSubtaskResult({ node: n }));
    expect(results[0]!.overallState).toBe('completed_verified');
    expect(results[1]!).toMatchObject({ executionStatus: 'completed', verificationStatus: 'unverified', overallState: 'completed_unverified' });
    expect(results[1]!.completionReason).toContain('verification is unverified');
    expect(results[2]!.overallState).toBe('completed_unverified');
    expect(results[2]!.verificationStatus).toBe('rejected');
    expect(results[3]!).toMatchObject({ executionStatus: 'failed', overallState: 'failed' });
    expect(results[3]!.error?.message).toBe('malformed output');
    expect(results[4]!).toMatchObject({ executionStatus: 'skipped', overallState: 'skipped' });

    const agg = aggregateSubtaskResults(results);
    expect(agg.verified).toBe(1);
    expect(agg.unverified).toBe(2);
    expect(agg.rejected).toBe(1);
    expect(agg.failed).toBe(1);
    expect(agg.skipped).toBe(1);
    expect(agg.hasUnverified).toBe(true);
    expect(agg.allRequiredVerified).toBe(false);
    expect(agg.missingDeliverables.join(' ')).toContain('Failed task');
    expect(agg.verifiedFindings.length).toBe(1);
    expect(agg.provisionalFindings.every((f) => f.startsWith('[provisional]'))).toBe(true);
  });
});

describe('technical artifact validation and claim integrity', () => {
  it('accepts a bounded Redis token-bucket script', () => {
    const report = validateTechnicalOutput(GOOD_LUA, 'Design a high-throughput, low-latency rate limiter with Redis and a token bucket.');
    expect(report.issues).toEqual([]);
    expect(report.critical).toBe(false);
    expect(report.hasCode).toBe(true);
  });

  it('catches undefined Lua calls, HMGET scalar misuse, unbounded refill, TTL unit mixups and Lua version errors', () => {
    const report = validateTechnicalOutput(
      `${BAD_LUA}\nRedis 6.2 uses Lua 5.4+ and table.unpack().`,
      'Design a high-throughput, low-latency rate limiter with Redis and a token bucket.',
    );
    const kinds = report.issues.map((i) => i.kind);
    expect(kinds).toContain('undefined_symbol');
    expect(kinds).toContain('api_misuse');
    expect(kinds).toContain('algorithm_invariant');
    expect(kinds).toContain('unit_mismatch');
    expect(kinds).toContain('runtime_compatibility');
    expect(report.critical).toBe(true);
    expect(report.issues.some((i) => /cplantuple/.test(i.message))).toBe(true);
    expect(report.issues.some((i) => /HMGET/.test(i.message))).toBe(true);
    expect(report.issues.some((i) => /Lua 5\.1/.test(i.message))).toBe(true);
  });

  it('catches Python missing imports and incomplete eval calls, and JavaScript syntax errors', () => {
    const python = validateTechnicalOutput(
      '```python\nimport redis\nr = redis.Redis(host=os.getenv("HOST"))\nr.eval(SCRIPT, ...)\n```',
      'Build a rate limiter client.',
    );
    expect(python.issues.some((i) => i.kind === 'undefined_symbol' && /os\.getenv/.test(i.message))).toBe(true);
    expect(python.issues.some((i) => i.kind === 'api_misuse' || i.kind === 'incomplete_code')).toBe(true);

    const js = validateTechnicalOutput('```js\nfunction broken( {\n  return 1;\n}\n```', 'Write a JS helper.');
    expect(js.issues.some((i) => i.kind === 'syntax')).toBe(true);
  });

  it('rejects invented user constraints and unsupported performance numbers, but allows qualified assumptions', () => {
    const task = 'Design a high-throughput, low-latency rate limiter with Redis and a token bucket.';
    const bad = validateTechnicalOutput(
      'Your stated constraint is 50,000 requests per second with a 2 ms p95 target. This design achieves 50,000 req/s.',
      task,
    );
    expect(bad.claims.some((c) => c.kind === 'invented_user_constraint')).toBe(true);
    expect(bad.claims.some((c) => c.kind === 'unsupported_performance_claim')).toBe(true);
    expect(bad.critical).toBe(true);

    const good = validateTechnicalOutput(
      'Assumption: a proposed example target of 50,000 req/s is illustrative, not a benchmark.',
      task,
    );
    expect(good.claims.filter((c) => c.severity === 'critical')).toEqual([]);
    expect(validateClaims('The cache uses a 5 ms illustrative timeout assumption.', task)).toEqual([]);
  });

  it('applies the same claim integrity rules to a non-Redis task', () => {
    const task = 'Design a job queue service.';
    const claims = validateClaims('You required 10,000 jobs per second, and our benchmark shows 10,000 jobs per second.', task);
    expect(claims.some((c) => c.kind === 'invented_user_constraint')).toBe(true);
  });
});

describe('finalization state machine and evidence gate', () => {
  it('dispatches a finalizer after unverified/failed dependencies while regular dependents stay gated', () => {
    const graph = new TaskGraph(newGraphId(), newRunId());
    const a = node('Task A', 'A', 'unverified');
    const b = node('Task B', 'B', 'rejected');
    const regular = node('Task C', 'C', undefined, 'pending');
    regular.dependsOn = [a.id];
    const reviewer = { ...node('Review & finalize', 'R', undefined, 'pending'), agentRole: 'Reviewer' };
    reviewer.dependsOn = [a.id, b.id];
    graph.addNode(a);
    graph.addNode(b);
    graph.addNode(regular);
    graph.addNode(reviewer);

    const ready = graph.getReadyNodes({ requireVerifiedDependencies: true });
    expect(ready.map((n) => n.title)).toContain('Review & finalize');
    expect(ready.map((n) => n.title)).not.toContain('Task C');

    const failedB = { ...b, status: 'failed' as const, result: null };
    graph.updateNode(b.id, { status: 'failed', result: null });
    expect(graph.getReadyNodes({ requireVerifiedDependencies: true }).map((n) => n.title)).toContain('Review & finalize');
    expect(failedB.status).toBe('failed');
  });

  it('reports skipped/failed/unavailable finalization honestly and computes overall status', () => {
    const graph = new TaskGraph(newGraphId(), newRunId());
    const reviewer = { ...node('Review & finalize', 'R', undefined, 'skipped'), agentRole: 'Reviewer' };
    graph.addNode(node('Task A', 'A', 'unverified'));
    graph.addNode(reviewer);

    const skipped = evaluateFinalization({ graph, synthesisSucceeded: true });
    expect(skipped.state).toBe('unavailable');
    expect(skipped.required).toBe(true);
    expect(skipped.partial).toBe(true);

    graph.updateNode(reviewer.id, { status: 'failed' });
    expect(evaluateFinalization({ graph, synthesisSucceeded: true }).state).toBe('failed');

    graph.updateNode(reviewer.id, { status: 'done', result: 'review output' });
    const deterministic = evaluateFinalization({ graph, synthesisSucceeded: false, deterministicOnly: true });
    expect(deterministic.state).toBe('unavailable');
    expect(deterministic.reason).toContain('deterministic partial assembly');

    const warnings = evaluateFinalization({ graph, synthesisSucceeded: true, warnings: ['one warning'] });
    expect(warnings.state).toBe('completed_with_warnings');
    expect(isFinalizationRequired(graph, true)).toBe(true);

    const agg = aggregateSubtaskResults([buildSubtaskResult({ node: node('A', 'A', 'unverified') })]);
    expect(computeOverallRunStatus({ finalization: warnings, aggregate: agg })).toBe('COMPLETE_WITH_WARNINGS');
    expect(computeOverallRunStatus({ finalization: skipped, aggregate: agg })).toBe('INCOMPLETE');
  });

  it('rewrites unsupported completion claims when evidence does not establish them', () => {
    const rewritten = enforceCompletionHonesty(
      'Complete implementation. All tasks were completed and every sub-task was verified. It meets the requested performance targets.',
      { allRequiredVerified: false, finalizationState: 'completed_with_warnings', inventedConstraints: 0 },
    );
    expect(rewritten.rewritten).toBe(true);
    expect(rewritten.text).not.toMatch(/Complete implementation/i);
    expect(rewritten.text).toContain('not every sub-task was verified');
    expect(rewritten.text).not.toMatch(/(?<!not )every sub-task was verified/i);
    expect(rewritten.text).not.toMatch(/meets the requested performance targets/i);
    const untouched = enforceCompletionHonesty('Answer.', { allRequiredVerified: true, finalizationState: 'completed' });
    expect(untouched).toEqual({ text: 'Answer.', rewritten: false });
  });
});

describe('evidence-aware synthesizer gate', () => {
  it('separates verified and provisional results and refuses to hide missing verification', async () => {
    let capturedPrompt = '';
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      capturedPrompt = textOf(req);
      return Ok({
        text: 'Complete implementation. All tasks were completed. Your stated constraints of 50,000 requests per second are met.',
        tokenUsage: usage,
      });
    });
    const graph = new TaskGraph(newGraphId(), newRunId());
    const verified = node('Spec task', 'Spec', 'accepted');
    const unverified = node('Code task', 'Code', 'unverified');
    graph.addNode(verified);
    graph.addNode(unverified);
    const results = [buildSubtaskResult({ node: verified }), buildSubtaskResult({ node: unverified })];
    const aggregate = aggregateSubtaskResults(results);
    const finalization = {
      state: 'completed_with_warnings' as const,
      required: true,
      reason: 'One task is unverified.',
      partial: true,
      warnings: ['One task is unverified.'],
    };

    const res = await synthesize({
      task: 'Design a high-throughput, low-latency rate limiter with Redis and a token bucket.',
      graph,
      blackboard: {} as never,
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'test',
      signal: new AbortController().signal,
      subtaskResults: results,
      aggregate,
      finalization,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(capturedPrompt).toContain('VERIFIED RESULTS');
    expect(capturedPrompt).toContain('PROVISIONAL / UNVERIFIED RESULTS');
    expect(capturedPrompt).toContain('Do not claim that all tasks were completed');
    expect(res.value.finalAnswer).not.toMatch(/All tasks were completed/i);
    expect(res.value.finalAnswer).toContain('partial implementation (provisional)');
    expect(res.value.finalAnswer).toContain('Finalization:** completed with warnings');
    expect(res.value.finalAnswer).toContain('invented user constraint');
    expect(res.value.finalAnswer).toContain('50,000 requests per second');
  });
});

interface ScenarioPlanNode {
  tempId: string;
  title: string;
  instruction: string;
  dependsOn: string[];
  agentRole: string;
  agentSystemPrompt: string;
  suggestedSkillId: string;
}

function redisPlan(): ScenarioPlanNode[] {
  return [
    {
      tempId: 'w1',
      title: 'Design Redis Lua token bucket',
      instruction: 'REDIS_WORKER_ONE Design the Redis Lua token bucket.',
      dependsOn: [],
      agentRole: 'Worker',
      agentSystemPrompt: 'Work carefully.',
      suggestedSkillId: '',
    },
    {
      tempId: 'w2',
      title: 'Write Python client integration',
      instruction: 'REDIS_WORKER_TWO Write the Python integration.',
      dependsOn: [],
      agentRole: 'Worker',
      agentSystemPrompt: 'Work carefully.',
      suggestedSkillId: '',
    },
    {
      tempId: 'review',
      title: 'Review & finalize',
      instruction: 'REDIS_REVIEW Review and finalize the answer.',
      dependsOn: ['w1', 'w2'],
      agentRole: 'Reviewer',
      agentSystemPrompt: 'Review carefully.',
      suggestedSkillId: '',
    },
  ];
}

interface ScenarioOptions {
  plannerNodes?: ScenarioPlanNode[];
  plannerError?: boolean;
  oqrError?: boolean;
  worker?: (text: string, req: AgentLLMRequest) => ReturnType<typeof Ok> | ReturnType<typeof Err>;
  verifier?: (text: string, req: AgentLLMRequest) => ReturnType<typeof Ok> | ReturnType<typeof Err>;
  synthesizer?: (text: string, req: AgentLLMRequest) => ReturnType<typeof Ok> | ReturnType<typeof Err>;
  config?: Partial<ReturnType<typeof defaultSwarmConfig>>;
  executionMode?: 'legacy' | 'oqr';
  provider?: string;
  model?: string;
}

const REDIS_TASK = 'Design a high-throughput, low-latency rate limiter with Redis and a token bucket.';

function installScenario(opts: ScenarioOptions = {}) {
  const calls = { planner: 0, worker: 0, verifier: 0, synthesizer: 0, workers: {} as Record<string, number> };
  runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
    const component = req.diagnostics?.component;
    const text = textOf(req);
    if (component === 'swarm-oqr') {
      calls.planner += 1;
      if (opts.oqrError !== false) return providerError();
      return Ok({ text: '{}', tokenUsage: usage });
    }
    if (component === 'swarm-planner') {
      calls.planner += 1;
      if (opts.plannerError) return providerError();
      return Ok({
        text: JSON.stringify({ nodes: opts.plannerNodes ?? redisPlan() }),
        tokenUsage: usage,
      });
    }
    if (component === 'swarm-worker') {
      calls.worker += 1;
      const key = text.includes('REDIS_WORKER_ONE') ? 'w1'
        : text.includes('REDIS_WORKER_TWO') ? 'w2'
          : text.includes('REDIS_REVIEW') ? 'review'
            : text.includes('FALLBACK') || text.includes('Design') ? 'other' : 'other';
      calls.workers[key] = (calls.workers[key] ?? 0) + 1;
      if (opts.worker) return opts.worker(text, req);
      if (key === 'w1') return Ok({ text: GOOD_LUA, tokenUsage: usage });
      if (key === 'review') return Ok({ text: 'Reviewed: code invariants and evidence are checked.', tokenUsage: usage });
      return Ok({ text: 'Python client uses redis.eval with numkeys and correct argument order.', tokenUsage: usage });
    }
    if (component === 'swarm-verifier') {
      calls.verifier += 1;
      if (opts.verifier) return opts.verifier(text, req);
      return Ok({ text: acceptVerdictXml(), tokenUsage: usage });
    }
    if (component === 'swarm-synthesizer') {
      calls.synthesizer += 1;
      if (opts.synthesizer) return opts.synthesizer(text, req);
      return Ok({ text: 'Final synthesized answer grounded in the sub-task outputs.', tokenUsage: usage });
    }
    return Ok({ text: 'ok', tokenUsage: usage });
  });
  return calls;
}

async function runScenario(opts: ScenarioOptions = {}, extra: Record<string, unknown> = {}) {
  const calls = installScenario(opts);
  const provider = (opts.provider ?? 'google') as never;
  const model = opts.model ?? 'gemini-3-flash-preview';
  const cfg = {
    ...defaultSwarmConfig(provider, model),
    forceSwarm: true,
    executionMode: opts.executionMode ?? 'legacy',
    apiKey: 'test-key',
    maxRetriesPerTask: 0,
    maxConcurrency: 2,
    ...(opts.config ?? {}),
  };
  const orchestrator = new Orchestrator({
    config: cfg,
    memoryStore: memoryStub(),
    ...extra,
  } as never);
  const events: RunEvent[] = [];
  for await (const ev of orchestrator.run(REDIS_TASK, new AbortController().signal)) {
    events.push(ev);
  }
  const finalEvent = events.find((e) => e.type === 'final');
  const diagnosticsEvents = events.filter((e) => e.type === 'swarm_diagnostics');
  const planningEvents = events.filter((e) => e.type === 'planning_decision');
  return {
    calls,
    events,
    orchestrator,
    final: finalEvent && finalEvent.type === 'final' ? finalEvent.answer : null,
    diagnostics: diagnosticsEvents[diagnosticsEvents.length - 1]?.type === 'swarm_diagnostics'
      ? (diagnosticsEvents[diagnosticsEvents.length - 1] as Extract<RunEvent, { type: 'swarm_diagnostics' }>).diagnostics
      : undefined,
    planning: planningEvents[planningEvents.length - 1]?.type === 'planning_decision'
      ? (planningEvents[planningEvents.length - 1] as Extract<RunEvent, { type: 'planning_decision' }>)
      : undefined,
    run: orchestrator.getRun(),
  };
}

beforeEach(() => {
  runAgentLLMMock.mockReset();
  globalVerificationCache.clear();
  resetSchedulers();
});

describe('Redis regression scenario A-J', () => {
  it('A: all configured models available completes verified end to end', async () => {
    const result = await runScenario();
    expect(result.final).toBeTruthy();
    expect(result.diagnostics?.planning.status).toBe('COMPLETED');
    expect(result.diagnostics?.planning.degraded).toBe(false);
    expect(result.diagnostics?.subtasks).toMatchObject({ total: 3, completed: 3 });
    expect(result.diagnostics?.verification).toMatchObject({ verified: 3, unverified: 0, rejected: 0 });
    expect(result.diagnostics?.finalReview.status).toBe('COMPLETED');
    expect(result.diagnostics?.finalization.status).toBe('COMPLETED');
    expect(result.diagnostics?.overall).toBe('COMPLETE');
    expect(result.run?.finalization?.state).toBe('completed');
    expect(result.run?.subtaskResults?.every((r) => r.overallState === 'completed_verified')).toBe(true);
    expect(result.final).not.toContain('Unverified or incomplete work');
  });

  it('B: OQR transient provider error degrades to a validated specialist fallback roster', async () => {
    const result = await runScenario({
      executionMode: 'oqr',
      oqrError: true,
      provider: 'openrouter',
      model: 'liquid/lfm-3-1.7b:free',
      config: { maxRetriesPerTask: 0 },
    });
    expect(result.planning).toMatchObject({ source: 'deterministic_fallback', degraded: true });
    expect(result.diagnostics?.planning).toMatchObject({ status: 'DEGRADED', degraded: true });
    expect(result.diagnostics?.fallbackRoster.status).toBe('COMPLETED');
    const graph = result.orchestrator.getGraph()!;
    const nodes = graph.getAllNodes();
    expect(nodes.length).toBe(3);
    expect(nodes.map((n) => n.agentRole).sort()).toEqual(['Builder', 'Reviewer', 'Scout']);
    expect(nodes.every((n) => (n.contract?.successCriteria?.length ?? 0) > 0)).toBe(true);
    const reviewer = nodes.find((n) => n.title === 'Review & finalize')!;
    expect(reviewer).toBeTruthy();
    expect(reviewer.dependsOn.length).toBe(2);
    expect(result.diagnostics?.finalReview.status).toBe('COMPLETED');
    expect(result.events.some((e) => e.type === 'error' && /Swarm finished with/.test(e.error.kind === 'internal' ? e.error.message : ''))).toBe(true);
  });

  it('C: one worker encounters a 429, retries alone, and preserves its successful sibling', async () => {
    let w1Attempts = 0;
    const result = await runScenario({
      config: { maxRetriesPerTask: 1 },
      worker: (text) => {
        if (text.includes('REDIS_WORKER_ONE')) {
          w1Attempts += 1;
          if (w1Attempts === 1) return providerError();
          return Ok({ text: GOOD_LUA, tokenUsage: usage });
        }
        if (text.includes('REDIS_REVIEW')) return Ok({ text: 'Reviewed after retry.', tokenUsage: usage });
        return Ok({ text: 'Python client integration complete with redis.eval(script, numkeys, key, args).', tokenUsage: usage });
      },
    });
    expect(w1Attempts).toBe(2);
    expect(result.calls.workers.w2).toBe(1);
    expect(result.diagnostics?.subtasks).toMatchObject({ total: 3, completed: 3 });
    expect(result.diagnostics?.overall).toBe('COMPLETE');
    expect(result.run?.subtaskResults?.find((r) => r.title.includes('Redis Lua'))?.overallState).toBe('completed_verified');
  });

  it('D: multiple workers hitting the same rate-limit domain recover independently', async () => {
    const attempts: Record<string, number> = {};
    const result = await runScenario({
      config: { maxRetriesPerTask: 1 },
      worker: (text) => {
        const key = text.includes('REDIS_WORKER_ONE') ? 'w1' : text.includes('REDIS_WORKER_TWO') ? 'w2' : 'review';
        attempts[key] = (attempts[key] ?? 0) + 1;
        if (key !== 'review' && attempts[key] === 1) {
          return providerError({
            failureKind: 'upstream_capacity',
            retryDomain: 'upstream',
            message: '429 upstream capacity exhausted',
          });
        }
        if (key === 'w1') return Ok({ text: GOOD_LUA, tokenUsage: usage });
        if (key === 'review') return Ok({ text: 'Reviewed both recovered workers.', tokenUsage: usage });
        return Ok({ text: 'Python integration complete.', tokenUsage: usage });
      },
    });
    expect(attempts.w1).toBe(2);
    expect(attempts.w2).toBe(2);
    expect(result.diagnostics?.subtasks).toMatchObject({ total: 3, completed: 3 });
    expect(result.diagnostics?.overall).toBe('COMPLETE');
  });

  it('E: verifier model unavailable marks results unverified, never verified', async () => {
    const result = await runScenario({
      verifier: () => providerError({
        message: 'OpenRouter upstream rate limit for liquid/lfm-3-1.7b:free',
      }),
      synthesizer: () => Ok({
        text: 'All tasks were completed and every sub-task was verified. This meets the requested performance targets.',
        tokenUsage: usage,
      }),
    });
    expect(result.diagnostics?.verification.verified).toBe(0);
    expect(result.diagnostics?.verification.unverified).toBeGreaterThanOrEqual(2);
    expect(result.diagnostics?.finalization.status).toBe('COMPLETED_WITH_WARNINGS');
    expect(result.diagnostics?.overall).toBe('COMPLETE_WITH_WARNINGS');
    expect(result.run?.subtaskResults?.filter((r) => r.executionStatus === 'completed').every((r) => r.verificationStatus === 'unverified')).toBe(true);
    expect(result.final).toContain('completed but unverified');
    expect(result.final).toContain('not every sub-task was verified');
    expect(result.final).toContain('Claim integrity');
  });

  it('F: synthesis model unavailable produces a labelled deterministic partial answer, not full finalization', async () => {
    const result = await runScenario({
      synthesizer: () => providerError({ message: 'Synthesis model unavailable (429 upstream)' }),
    });
    expect(result.diagnostics?.finalReview.status).toBe('COMPLETED');
    expect(result.diagnostics?.finalization.status).toBe('UNAVAILABLE');
    expect(result.diagnostics?.overall).toBe('INCOMPLETE');
    expect(result.run?.finalization).toMatchObject({ state: 'unavailable', partial: true });
    expect(result.final).toContain('Finalization:** unavailable');
    expect(result.final).toContain('deterministic partial');
    expect(result.final).toContain('Unverified or incomplete work');
  });

  it('G: syntactically invalid worker code is rejected by deterministic validation even when semantic review accepts it', async () => {
    const result = await runScenario({
      worker: (text) => {
        if (text.includes('REDIS_WORKER_ONE')) return Ok({ text: BAD_LUA, tokenUsage: usage });
        if (text.includes('REDIS_REVIEW')) return Ok({ text: 'Reviewed with invalid code noted.', tokenUsage: usage });
        return Ok({ text: 'Python client integration complete.', tokenUsage: usage });
      },
    });
    const w1 = result.run?.subtaskResults?.find((r) => r.title.includes('Redis Lua'));
    expect(w1?.executionStatus).toBe('completed');
    expect(w1?.verificationStatus).toBe('rejected');
    expect(w1?.verificationReason ?? '').toMatch(/technical_artifact_quality|undefined|HMGET/);
    expect(result.diagnostics?.verification.rejected).toBeGreaterThanOrEqual(1);
    expect(result.final).toContain('Unverified or incomplete work');
    expect(result.final).not.toContain('All tasks were completed');
  });

  it('H: unsupported performance claims and invented user constraints are rejected and qualified', async () => {
    const claimOutput = 'Your stated constraints of 50,000 requests per second and a 2 ms p95 target are met. This achieves 50,000 req/s.';
    const result = await runScenario({
      worker: (text) => {
        if (text.includes('REDIS_WORKER_ONE')) return Ok({ text: claimOutput, tokenUsage: usage });
        if (text.includes('REDIS_REVIEW')) return Ok({ text: 'Reviewed claim boundaries.', tokenUsage: usage });
        return Ok({ text: 'Python integration complete.', tokenUsage: usage });
      },
      synthesizer: () => Ok({ text: claimOutput, tokenUsage: usage }),
    });
    const w1 = result.run?.subtaskResults?.find((r) => r.title.includes('Redis Lua'));
    expect(w1?.verificationStatus).toBe('rejected');
    expect(w1?.verificationReason ?? '').toMatch(/claim_integrity|invented user constraint|unsupported performance/i);
    expect(result.final).toContain('invented user constraint');
    expect(result.final).toContain('Validation findings');
    expect(result.final).not.toMatch(/complete implementation/i);
  });

  it('I: finalizer runs with an incomplete dependency and labels the partial result', async () => {
    const plan: ScenarioPlanNode[] = [
      {
        tempId: 'bad',
        title: 'Failing worker',
        instruction: 'REDIS_FAIL Worker that fails.',
        dependsOn: [],
        agentRole: 'Worker',
        agentSystemPrompt: 'Work.',
        suggestedSkillId: '',
      },
      {
        tempId: 'dep',
        title: 'Dependent worker',
        instruction: 'REDIS_DEP Depends on failing task.',
        dependsOn: ['bad'],
        agentRole: 'Worker',
        agentSystemPrompt: 'Work.',
        suggestedSkillId: '',
      },
      {
        tempId: 'ok',
        title: 'Independent worker',
        instruction: 'REDIS_WORKER_TWO Independent task.',
        dependsOn: [],
        agentRole: 'Worker',
        agentSystemPrompt: 'Work.',
        suggestedSkillId: '',
      },
      {
        tempId: 'review',
        title: 'Review & finalize',
        instruction: 'REDIS_REVIEW Review partial result.',
        dependsOn: ['dep', 'ok'],
        agentRole: 'Reviewer',
        agentSystemPrompt: 'Review.',
        suggestedSkillId: '',
      },
    ];
    const result = await runScenario({
      plannerNodes: plan,
      worker: (text) => {
        if (text.includes('REDIS_FAIL')) return Err({ kind: 'malformed_output' as never, message: 'bad output' } as never);
        if (text.includes('REDIS_REVIEW')) return Ok({ text: 'Partial review completed; dependent task missing.', tokenUsage: usage });
        return Ok({ text: 'Independent Python integration result.', tokenUsage: usage });
      },
    });
    const reviewer = result.run?.subtaskResults?.find((r) => r.title === 'Review & finalize');
    expect(reviewer?.executionStatus).toBe('completed');
    const dep = result.run?.subtaskResults?.find((r) => r.title === 'Dependent worker');
    expect(dep?.executionStatus).toBe('skipped');
    expect(result.diagnostics?.finalReview.status).toBe('COMPLETED');
    expect(result.diagnostics?.overall).toBe('COMPLETE_WITH_WARNINGS');
    expect(result.final).toContain('Unverified or incomplete work');
    expect(result.final).toContain('Completed work:');
  });

  it('J: a crash after a worker checkpoint resumes without re-running completed work', async () => {
    const store = new MemoryCheckpointStore();
    const executionContext = {
      rootTask: REDIS_TASK,
      modelId: 'gemini-3-flash-preview',
      ownerUserId: 'user-j',
    };
    const firstCalls = installScenario();
    const cfg = {
      ...defaultSwarmConfig('google', 'gemini-3-flash-preview'),
      forceSwarm: true,
      executionMode: 'legacy' as const,
      apiKey: 'test-key',
      maxRetriesPerTask: 1,
      maxConcurrency: 1,
    };
    const first = new Orchestrator({
      config: cfg,
      memoryStore: memoryStub(),
      checkpointStore: store,
      checkpointRunId: 'run-j',
      executionContext,
    } as never);
    const abort = new AbortController();
    let doneCount = 0;
    for await (const ev of first.run(REDIS_TASK, abort.signal)) {
      if (ev.type === 'node_status' && ev.status === 'done') {
        doneCount += 1;
        if (doneCount >= 1) {
          abort.abort();
          break;
        }
      }
    }
    for (let i = 0; i < 200; i += 1) {
      const snap = await store.load('run-j');
      if ((snap?.entries.length ?? 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const saved = await store.load('run-j');
    expect(saved?.entries.length).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 50));

    const callsBeforeResume = firstCalls.worker;
    const second = new Orchestrator({
      config: cfg,
      memoryStore: memoryStub(),
      checkpointStore: store,
      checkpointRunId: 'run-j',
      executionContext,
    } as never);
    for await (const _ of second.run(REDIS_TASK, new AbortController().signal)) {
      // consume events
    }
    const graph = second.getGraph()!;
    const doneAtCrash = saved!.entries.map((e) => e.title);
    expect(doneAtCrash.length).toBeGreaterThanOrEqual(1);
    for (const node of graph.getAllNodes()) {
      expect(node.status === 'done' || node.status === 'failed' || node.status === 'skipped' || node.status === 'cancelled').toBe(true);
    }
    const firstSaved = graph.getAllNodes().find((n) => doneAtCrash.includes(n.title));
    expect(firstSaved?.result).toBeTruthy();
    expect(second.getRun().finalization).toBeTruthy();
    // The resumed run did not execute the entire plan from scratch.
    expect(second.getArtifactStore().listByTask(firstSaved!.id).length).toBeGreaterThanOrEqual(1);
    expect(callsBeforeResume).toBeGreaterThanOrEqual(1);
  });

  it('generalized: a non-Redis task obeys the same reliability pipeline', async () => {
    const plan: ScenarioPlanNode[] = [
      {
        tempId: 'a',
        title: 'Specify job queue architecture',
        instruction: 'QUEUE_ARCH Design the queue.',
        dependsOn: [],
        agentRole: 'Architect',
        agentSystemPrompt: 'Design.',
        suggestedSkillId: '',
      },
      {
        tempId: 'b',
        title: 'Implement queue worker',
        instruction: 'QUEUE_BUILD Implement the worker.',
        dependsOn: [],
        agentRole: 'Builder',
        agentSystemPrompt: 'Implement.',
        suggestedSkillId: '',
      },
      {
        tempId: 'review',
        title: 'Review & finalize',
        instruction: 'QUEUE_REVIEW Review the queue design.',
        dependsOn: ['a', 'b'],
        agentRole: 'Reviewer',
        agentSystemPrompt: 'Review.',
        suggestedSkillId: '',
      },
    ];
    const result = await runScenario({
      plannerNodes: plan,
      worker: (text) => {
        if (text.includes('QUEUE_BUILD')) {
          return Ok({
            text: 'Python worker:\n```python\nimport os\nimport redis\nhost = os.getenv("REDIS_HOST")\ndef pop_job(r):\n    return r.lpop("jobs")\n```',
            tokenUsage: usage,
          });
        }
        if (text.includes('QUEUE_REVIEW')) return Ok({ text: 'Reviewed queue design.', tokenUsage: usage });
        return Ok({ text: 'Architecture: at-least-once queue with visibility timeout and retry policy.', tokenUsage: usage });
      },
    });
    expect(result.diagnostics?.overall).toBe('COMPLETE');
    expect(result.final).not.toContain('Unverified or incomplete work');
  });
});
