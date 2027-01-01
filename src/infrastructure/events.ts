/**
 * Canonical conversation and execution event model.
 *
 * Every durable history surface — conversations, turns, tools, workspaces,
 * intelligence, integrations, maintenance — emits the same versioned envelope.
 * Payloads for the high-traffic families have strict schemas; a large binary or
 * document body is never embedded, it is referenced through a content-addressed
 * artifact ref instead.
 *
 * Secret-looking fields are rejected at validation time. An event stream is
 * readable by agents and operators, so a raw credential reaching it would defeat
 * every runtime boundary that keeps secrets out of tool output.
 */

import { z } from 'zod';
import { uuidv7 } from '../lib/uuid';
import { streamIdForIdentity, type ExecutionIdentity } from './identity';

export const EVENT_SCHEMA_VERSION = 1;
export const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024;

export const eventTypeSchema = z.enum([
  // identity and conversations
  'agent.created',
  'agent.updated',
  'agent.archived',
  'conversation.created',
  'conversation.forked',
  'conversation.closed',
  'session.connected',
  'session.disconnected',
  // turns
  'turn.submitted',
  'turn.queued',
  'turn.started',
  'turn.paused',
  'turn.interrupted',
  'turn.resumed',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  // model execution
  'model.request',
  'model.response',
  'model.usage.recorded',
  'model.error',
  'model.retry',
  'model.compaction',
  // tools and approvals
  'tool.requested',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'approval.requested',
  'approval.granted',
  'approval.rejected',
  // workspace
  'workspace.provisioned',
  'resource.materialized',
  'command.executed',
  'file.changed',
  'process.started',
  'process.stopped',
  'checkpoint.created',
  'checkpoint.restored',
  'workspace.forked',
  'changeset.promoted',
  'changeset.rolled_back',
  // intelligence
  'memory.retrieved',
  'memory.updated',
  'experience.recorded',
  'lesson.proposed',
  'procedure.adopted',
  'procedure.retired',
  'rsi.experiment.created',
  'rsi.candidate.evaluated',
  'rsi.canary.started',
  'improvement.activated',
  'improvement.rolled_back',
  // external integrations
  'adapter.connected',
  'message.inbound',
  'message.authenticated',
  'message.dispatched',
  'message.delivered',
  'message.rejected',
  // system maintenance
  'candidate.created',
  'candidate.built',
  'candidate.verified',
  'activation.requested',
  'guardian.started',
  'health.check.completed',
  'rollback.performed',
  // artifacts and automations
  'artifact.created',
  'artifact.revision.created',
  'artifact.revision.promoted',
  'artifact.revision.verified',
  'automation.created',
  'automation.scheduled',
  'automation.run.started',
  'automation.run.completed',
  'automation.run.failed',
  'automation.paused',
  'automation.resumed',
  'automation.cancelled',
]);
export type EventType = z.infer<typeof eventTypeSchema>;

const identifierSchema = z.string().trim().min(1).max(200);
const timestampSchema = z.number().int().nonnegative();
const artifactRefSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/, 'artifact refs are content-addressed sha256 refs');

export const eventScopeSchema = z
  .object({
    tenantId: identifierSchema,
    agentProfileId: identifierSchema.optional(),
    conversationId: identifierSchema.optional(),
    sessionId: identifierSchema.optional(),
    turnId: identifierSchema.optional(),
    runId: identifierSchema.optional(),
    attemptId: identifierSchema.optional(),
    jobId: identifierSchema.optional(),
    workspaceId: identifierSchema.optional(),
    automationId: identifierSchema.optional(),
  })
  .strict();
export type EventScope = z.infer<typeof eventScopeSchema>;

export const eventSourceSchema = z
  .object({
    kind: z.enum(['agent', 'server', 'scheduler', 'guardian', 'adapter', 'workspace', 'system']),
    id: z.string().max(200).optional(),
    version: z.string().max(80).optional(),
  })
  .strict();
export type EventSource = z.infer<typeof eventSourceSchema>;

const loosePayloadSchema = z.record(z.unknown());

/**
 * Strict payload schemas for the families other subsystems consume by field name.
 * Other types still get envelope validation, payload size bounds and secret-key
 * rejection, but keep an open record shape so new event types do not require a
 * mirrored schema before they can be emitted.
 */
const payloadSchemaByType: Partial<Record<EventType, z.ZodType<Record<string, unknown>>>> = {
  'turn.submitted': z.object({
    text: z.string().max(32_000).optional(),
    inputRef: artifactRefSchema.optional(),
    priority: z.number().int().optional(),
  }),
  'turn.started': z.object({ workerId: identifierSchema.optional(), attempt: z.number().int().nonnegative().optional() }),
  'turn.completed': z.object({ outcome: z.string().max(200).optional() }),
  'turn.failed': z.object({ errorClass: z.string().max(120), message: z.string().max(2_000).optional() }),
  'turn.paused': z.object({ reason: z.string().max(500).optional() }),
  'turn.resumed': z.object({ reason: z.string().max(500).optional() }),
  'turn.interrupted': z.object({ reason: z.string().max(500).optional() }),
  'turn.cancelled': z.object({ reason: z.string().max(500).optional() }),
  'model.usage.recorded': z.object({
    provider: z.string().max(80),
    model: z.string().max(160),
    inputTokens: z.number().int().nonnegative().nullable().optional(),
    outputTokens: z.number().int().nonnegative().nullable().optional(),
    cachedTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningTokens: z.number().int().nonnegative().nullable().optional(),
    costUsd: z.number().nonnegative().nullable().optional(),
    costSource: z.enum(['provider_reported', 'estimated', 'unknown']).optional(),
    pricingVersion: z.string().max(80).optional(),
    latencyMs: z.number().nonnegative().optional(),
  }),
  'tool.started': z.object({
    toolName: identifierSchema,
    callId: identifierSchema.optional(),
    durationMs: z.number().nonnegative().optional(),
  }),
  'tool.completed': z.object({
    toolName: identifierSchema.optional(),
    callId: identifierSchema.optional(),
    ok: z.boolean().optional(),
    durationMs: z.number().nonnegative().optional(),
  }),
  'tool.failed': z.object({
    toolName: identifierSchema.optional(),
    callId: identifierSchema.optional(),
    errorClass: z.string().max(120).optional(),
    message: z.string().max(2_000).optional(),
  }),
  'artifact.created': z.object({
    artifactId: identifierSchema,
    artifactType: identifierSchema,
    name: identifierSchema,
    revisionId: identifierSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  'artifact.revision.created': z.object({
    artifactId: identifierSchema,
    revisionId: identifierSchema,
    revisionNumber: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    parentRevisionId: identifierSchema.nullable().optional(),
  }),
  'artifact.revision.promoted': z.object({
    artifactId: identifierSchema,
    revisionId: identifierSchema,
    previousRevisionId: identifierSchema.nullable().optional(),
  }),
  'candidate.created': z.object({
    candidateId: identifierSchema,
    baseRevision: identifierSchema,
    kind: identifierSchema,
  }),
  'activation.requested': z.object({
    operationId: identifierSchema,
    candidateRevision: identifierSchema,
    reason: z.string().max(2_000).optional(),
  }),
  'guardian.started': z.object({
    operationId: identifierSchema,
    operation: identifierSchema,
  }),
  'health.check.completed': z.object({
    operationId: identifierSchema.optional(),
    healthy: z.boolean(),
    detail: z.string().max(2_000).optional(),
  }),
  'rollback.performed': z.object({
    operationId: identifierSchema.optional(),
    restoredRevision: identifierSchema,
    reason: z.string().max(2_000).optional(),
  }),
};

export function payloadSchemaFor(type: EventType): z.ZodType<Record<string, unknown>> {
  return payloadSchemaByType[type] ?? loosePayloadSchema;
}

export const eventEnvelopeInputSchema = z
  .object({
    type: eventTypeSchema,
    ts: timestampSchema.optional(),
    scope: eventScopeSchema,
    parentEventId: identifierSchema.optional(),
    causationId: identifierSchema.optional(),
    correlationId: identifierSchema.optional(),
    idempotencyKey: z.string().trim().min(1).max(300).optional(),
    source: eventSourceSchema,
    payload: loosePayloadSchema,
    artifactRefs: z.array(artifactRefSchema).max(32).optional(),
  })
  .strict();
export type EventEnvelopeInput = z.infer<typeof eventEnvelopeInputSchema>;

export interface EventEnvelope {
  readonly id: string;
  readonly schemaVersion: typeof EVENT_SCHEMA_VERSION;
  readonly type: EventType;
  readonly ts: number;
  readonly streamId: string;
  readonly sequence?: number;
  readonly scope: EventScope;
  readonly parentEventId: string | null;
  readonly causationId: string | null;
  readonly correlationId: string | null;
  readonly idempotencyKey: string;
  readonly source: EventSource;
  readonly payload: Record<string, unknown>;
  readonly artifactRefs: readonly string[];
}

/** Fields each event family requires so an event can be attributed and routed. */
const SCOPE_REQUIREMENTS: Partial<Record<EventType, readonly (keyof EventScope)[]>> = {
  'turn.submitted': ['tenantId', 'conversationId', 'turnId'],
  'turn.queued': ['tenantId', 'conversationId', 'turnId'],
  'turn.started': ['tenantId', 'conversationId', 'turnId'],
  'turn.paused': ['tenantId', 'conversationId', 'turnId'],
  'turn.interrupted': ['tenantId', 'conversationId', 'turnId'],
  'turn.resumed': ['tenantId', 'conversationId', 'turnId'],
  'turn.completed': ['tenantId', 'conversationId', 'turnId'],
  'turn.failed': ['tenantId', 'conversationId', 'turnId'],
  'turn.cancelled': ['tenantId', 'conversationId', 'turnId'],
  'model.request': ['tenantId', 'runId'],
  'model.response': ['tenantId', 'runId'],
  'model.usage.recorded': ['tenantId'],
  'tool.requested': ['tenantId', 'conversationId'],
  'tool.started': ['tenantId', 'conversationId', 'turnId'],
  'tool.completed': ['tenantId', 'conversationId', 'turnId'],
  'tool.failed': ['tenantId', 'conversationId', 'turnId'],
  'approval.requested': ['tenantId', 'conversationId'],
  'approval.granted': ['tenantId', 'conversationId'],
  'approval.rejected': ['tenantId', 'conversationId'],
  'workspace.provisioned': ['tenantId', 'workspaceId'],
  'checkpoint.created': ['tenantId', 'workspaceId'],
  'checkpoint.restored': ['tenantId', 'workspaceId'],
  'workspace.forked': ['tenantId', 'workspaceId'],
  'automation.created': ['tenantId', 'automationId'],
  'automation.run.started': ['tenantId', 'automationId'],
  'automation.run.completed': ['tenantId', 'automationId'],
  'automation.run.failed': ['tenantId', 'automationId'],
  'activation.requested': ['tenantId'],
  'guardian.started': ['tenantId'],
  'rollback.performed': ['tenantId'],
};

/** Keys whose values must never appear in the canonical event stream. */
const SECRET_KEY_PATTERN = /(api[_-]?key|secret|password|passwd|private[_-]?key|authorization|credential[_-]?value|access[_-]?token|refresh[_-]?token|bearer)/i;
const SECRET_VALUE_PATTERN = /\b(?:sk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b|Bearer\s+[A-Za-z0-9._-]{12,}/;

export function findSecretBearingPaths(value: unknown, path = 'payload'): string[] {
  const findings: string[] = [];
  const walk = (current: unknown, at: string, depth: number): void => {
    if (depth > 8) return;
    if (typeof current === 'string') {
      if (SECRET_VALUE_PATTERN.test(current)) findings.push(at);
      return;
    }
    if (Array.isArray(current)) {
      current.slice(0, 200).forEach((entry, index) => walk(entry, `${at}[${index}]`, depth + 1));
      return;
    }
    if (current && typeof current === 'object') {
      for (const [key, entry] of Object.entries(current as Record<string, unknown>)) {
        const nextPath = `${at}.${key}`;
        if (SECRET_KEY_PATTERN.test(key)) {
          findings.push(nextPath);
          continue;
        }
        walk(entry, nextPath, depth + 1);
      }
    }
  };
  walk(value, path, 0);
  return findings;
}

export type EventValidationResult =
  | { readonly ok: true; readonly event: EventEnvelope }
  | { readonly ok: false; readonly issues: readonly string[] };

export interface ParseEventOptions {
  readonly now?: () => number;
  readonly newId?: () => string;
}

/**
 * Validate untrusted event input into a canonical envelope.
 *
 * An omitted idempotency key gets a fresh event id as its key, so retries are
 * only deduplicated when the caller actually supplies the same key twice.
 */
export function parseEventEnvelope(raw: unknown, options: ParseEventOptions = {}): EventValidationResult {
  const parsed = eventEnvelopeInputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'event'}: ${issue.message}`),
    };
  }
  const input = parsed.data;
  const issues: string[] = [];

  const required = SCOPE_REQUIREMENTS[input.type];
  if (required) {
    for (const field of required) {
      if (!input.scope[field]) issues.push(`scope.${field} is required for ${input.type}`);
    }
  }

  const payloadResult = payloadSchemaFor(input.type).safeParse(input.payload);
  if (!payloadResult.success) {
    for (const issue of payloadResult.error.issues) {
      issues.push(`payload.${issue.path.join('.') || '(root)'}: ${issue.message}`);
    }
  }

  const secretPaths = findSecretBearingPaths(input.payload);
  if (secretPaths.length > 0) {
    issues.push(`payload contains secret-bearing fields: ${secretPaths.slice(0, 5).join(', ')}`);
  }

  const payloadBytes = new TextEncoder().encode(JSON.stringify(input.payload)).byteLength;
  if (payloadBytes > MAX_EVENT_PAYLOAD_BYTES) {
    issues.push(
      `payload is ${payloadBytes} bytes, over the ${MAX_EVENT_PAYLOAD_BYTES}-byte limit; store large content as an artifact and reference it`,
    );
  }

  if (issues.length > 0 || !payloadResult.success) return { ok: false, issues };

  const id = (options.newId ?? uuidv7)();
  return {
    ok: true,
    event: {
      id,
      schemaVersion: EVENT_SCHEMA_VERSION,
      type: input.type,
      ts: input.ts ?? (options.now ?? Date.now)(),
      streamId: streamIdForIdentity(input.scope as ExecutionIdentity),
      scope: input.scope,
      parentEventId: input.parentEventId ?? null,
      causationId: input.causationId ?? null,
      correlationId: input.correlationId ?? null,
      idempotencyKey: input.idempotencyKey ?? id,
      source: input.source,
      payload: payloadResult.data,
      artifactRefs: input.artifactRefs ?? [],
    },
  };
}

/** Event families that reconstruct a turn's execution history. */
export const TURN_TIMELINE_TYPES: readonly EventType[] = [
  'turn.submitted',
  'turn.queued',
  'turn.started',
  'turn.paused',
  'turn.interrupted',
  'turn.resumed',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'model.request',
  'model.response',
  'model.usage.recorded',
  'model.error',
  'model.retry',
  'model.compaction',
  'tool.requested',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'approval.requested',
  'approval.granted',
  'approval.rejected',
];

export { payloadSchemaByType as eventPayloadSchemas };
