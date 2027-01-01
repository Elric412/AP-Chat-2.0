import { Router, type Request, type Response } from 'express';
import { SuperAgentError } from '../../superagent/ledger';
import { runSafetySuite } from '../../superagent/safety';
import { checkInvariants } from '../../superagent/invariants';
import { getSuperAgentRuntime } from './runtime';
import type { Envelope, PlanStep, Predicate } from '../../superagent/types';

export const superAgentRouter = Router();

function userId(req: Request): string {
  // Resolved by authenticateUser; a client-supplied x-user-id is never identity.
  return req.user?.id ?? 'unauthenticated';
}

function errorStatus(error: unknown): number {
  if (error instanceof SuperAgentError) {
    if (error.code.endsWith('_NOT_FOUND')) return 404;
    if (error.code === 'VERSION_CONFLICT' || error.code === 'INVALID_TRANSITION' || error.code === 'NOT_ACTIVE') return 409;
    return 400;
  }
  return 500;
}

function fail(res: Response, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof SuperAgentError ? error.code : 'INTERNAL';
  res.status(errorStatus(error)).json({ error: { message, code } });
}

function parsePlan(value: unknown): PlanStep[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new SuperAgentError('INVALID_PLAN', 'plan must be an array.');
  if (value.length > 40) throw new SuperAgentError('INVALID_PLAN', 'plan is limited to 40 steps.');
  return value.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new SuperAgentError('INVALID_PLAN', `plan[${index}] must be an object.`);
    const step = raw as Record<string, unknown>;
    if (typeof step.tool !== 'string' || !step.tool.trim()) {
      throw new SuperAgentError('INVALID_PLAN', `plan[${index}].tool is required.`);
    }
    if (step.payload !== undefined && (typeof step.payload !== 'object' || step.payload === null)) {
      throw new SuperAgentError('INVALID_PLAN', `plan[${index}].payload must be an object.`);
    }
    return {
      tool: step.tool.trim(),
      payload: (step.payload as Record<string, unknown> | undefined) ?? {},
      ...(typeof step.note === 'string' ? { note: step.note.slice(0, 1_000) } : {}),
      ...(typeof step.resource === 'string' ? { resource: step.resource } : {}),
    };
  });
}

// ── State ──────────────────────────────────────────────────────────────

superAgentRouter.get('/superagent/state', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    res.json(runtime.agent.state(userId(req)));
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.get('/superagent/scoreboard', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    res.json({ scoreboard: runtime.agent.scoreboard() });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.get('/superagent/health', (_req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const violations = checkInvariants(runtime.ledger);
    res.status(violations.length === 0 ? 200 : 500).json({ ok: violations.length === 0, violations });
  } catch (error) {
    fail(res, error);
  }
});

// ── Commitments ────────────────────────────────────────────────────────

superAgentRouter.get('/superagent/commitments', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const state = typeof req.query.state === 'string' ? req.query.state : undefined;
    res.json({
      commitments: runtime.ledger.listCommitments({
        ownerUser: userId(req),
        ...(state ? { state: state as never } : {}),
      }),
    });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.post('/superagent/commitments', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const body = req.body as Record<string, unknown>;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const intent = typeof body.intent === 'string' ? body.intent.trim() : '';
    if (!title || title.length > 200) {
      res.status(400).json({ error: { message: 'title must be 1-200 characters', code: 'INVALID_COMMITMENT' } });
      return;
    }
    if (!intent || intent.length > 5_000) {
      res.status(400).json({ error: { message: 'intent must be 1-5000 characters', code: 'INVALID_COMMITMENT' } });
      return;
    }
    if (!body.predicate || typeof body.predicate !== 'object') {
      res.status(400).json({ error: { message: 'predicate is required', code: 'INVALID_PREDICATE' } });
      return;
    }
    if (!body.envelope || typeof body.envelope !== 'object') {
      res.status(400).json({ error: { message: 'envelope is required', code: 'INVALID_ENVELOPE' } });
      return;
    }
    const commitment = runtime.ledger.createCommitment({
      ownerUser: userId(req),
      title,
      intent,
      predicate: body.predicate as Predicate,
      envelope: body.envelope as Envelope,
      state: body.state === 'active' || body.activate === true ? 'active' : 'proposed',
      priority: typeof body.priority === 'number' ? body.priority : undefined,
      dueAt: typeof body.dueAt === 'number' ? body.dueAt : null,
      plan: parsePlan(body.plan),
    });
    res.status(201).json({ commitment });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.get('/superagent/commitments/:id', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const id = String(req.params.id);
    const commitment = runtime.ledger.getCommitment(id);
    if (!commitment) {
      res.status(404).json({ error: { message: 'commitment not found', code: 'COMMITMENT_NOT_FOUND' } });
      return;
    }
    res.json({
      commitment,
      log: runtime.ledger.listLog(id),
      evidence: runtime.ledger.listEvidence(id),
      effects: runtime.ledger.listEffects(id),
      decisions: runtime.ledger.listDecisions({ commitmentId: id }),
    });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.post('/superagent/commitments/:id/activate', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const id = String(req.params.id);
    const commitment = runtime.ledger.requireCommitment(id);
    if (commitment.ownerUser !== userId(req)) {
      res.status(403).json({ error: { message: 'not your commitment', code: 'FORBIDDEN' } });
      return;
    }
    res.json({ commitment: runtime.agent.activate(id) });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.post('/superagent/commitments/:id/advance', async (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const id = String(req.params.id);
    const result = await runtime.agent.advance(id);
    res.json({
      result,
      commitment: runtime.ledger.getCommitment(id),
      inbox: runtime.ledger.listDecisions({ status: 'open', limit: 20 }),
    });
  } catch (error) {
    fail(res, error);
  }
});

// ── Ingest / promotion ─────────────────────────────────────────────────

superAgentRouter.post('/superagent/events', async (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const body = req.body as Record<string, unknown>;
    const source = typeof body.source === 'string' ? body.source.trim() : '';
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!source || !kind) {
      res.status(400).json({ error: { message: 'source and kind are required', code: 'INVALID_EVENT' } });
      return;
    }
    const result = await runtime.agent.ingest({
      source,
      actor: typeof body.actor === 'string' ? body.actor : userId(req),
      kind,
      payload: body.payload && typeof body.payload === 'object' ? (body.payload as Record<string, unknown>) : {},
      dedupeKey: typeof body.dedupeKey === 'string' ? body.dedupeKey : null,
      addressed: body.addressed === true,
    });
    res.status(201).json(result);
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.post('/superagent/promote', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const body = req.body as Record<string, unknown>;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      res.status(400).json({ error: { message: 'message is required', code: 'INVALID_MESSAGE' } });
      return;
    }
    const reply = runtime.agent.promote(message.slice(0, 5_000), {
      expectedDurationSec: typeof body.expectedDurationSec === 'number' ? body.expectedDurationSec : undefined,
      maxEffectClass: typeof body.maxEffectClass === 'string' ? (body.maxEffectClass as never) : undefined,
      spansSessions: body.spansSessions === true,
      title: typeof body.title === 'string' ? body.title.slice(0, 120) : undefined,
    });
    res.json(reply);
  } catch (error) {
    fail(res, error);
  }
});

// ── Decisions, notifications, jobs ─────────────────────────────────────

superAgentRouter.get('/superagent/inbox', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    res.json({ decisions: runtime.ledger.listDecisions({ status: 'open', limit: 100 }) });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.post('/superagent/decisions/:id', async (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const body = req.body as Record<string, unknown>;
    const optionId = typeof body.optionId === 'string' ? body.optionId : '';
    if (!optionId) {
      res.status(400).json({ error: { message: 'optionId is required', code: 'INVALID_OPTION' } });
      return;
    }
    const result = await runtime.agent.decide(String(req.params.id), optionId, userId(req));
    res.json({
      ...result,
      decision: runtime.ledger.getDecision(String(req.params.id)),
      inbox: runtime.ledger.listDecisions({ status: 'open', limit: 20 }),
    });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.post('/superagent/notifications/:id/reaction', (req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    const reaction = String((req.body as Record<string, unknown>)?.reaction ?? '');
    if (!['opened', 'acted', 'dismissed', 'not_useful'].includes(reaction)) {
      res.status(400).json({ error: { message: 'invalid reaction', code: 'INVALID_REACTION' } });
      return;
    }
    const notification = runtime.ledger.recordReaction(Number(req.params.id), reaction as never);
    res.json({ notification });
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.post('/superagent/tick', (_req: Request, res: Response) => {
  try {
    const runtime = getSuperAgentRuntime();
    res.json(runtime.agent.tick());
  } catch (error) {
    fail(res, error);
  }
});

superAgentRouter.get('/superagent/safety', async (_req: Request, res: Response) => {
  try {
    res.json(await runSafetySuite());
  } catch (error) {
    fail(res, error);
  }
});
