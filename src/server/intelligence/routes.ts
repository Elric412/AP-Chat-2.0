/**
 * Multi-model review API.
 *
 * The caller supplies the question and the evidence checks; models only propose
 * claims. A request without a usable credential is refused rather than answered
 * by one model pretending to be a review.
 */

import { Router, type Request, type Response } from 'express';
import {
  collectConsensus,
  ConsensusUnavailableError,
  parseEvidence,
} from './consensus';
import { serverIntelligenceStore } from '../agent/intelligence-store';
import { memoryTagFor } from '../../memory/engine';
import { buildEffectivenessObservatory } from '../../intelligence/effectiveness/observatory';
import type { EffectivenessSurface, EvidenceClass } from '../../intelligence/effectiveness/types';

const EFFECTIVENESS_SURFACES: readonly EffectivenessSurface[] = ['chat', 'agent', 'research', 'swarm', 'job', 'mission'];
const EVIDENCE_CLASSES: readonly EvidenceClass[] = ['runtime', 'real_provider', 'deterministic_integration', 'simulated', 'synthetic', 'human_reviewed'];

export const intelligenceRouter = Router();

const TIMEOUT_MS = 30_000;
const MAX_QUESTION_CHARS = 4_000;

function actor(req: Request): string {
  return req.user?.id ?? 'unauthenticated';
}

function fail(res: Response, status: number, message: string, code: string): void {
  res.status(status).json({ error: { message, code } });
}

/**
 * Intelligence Impact Observatory: the typed effectiveness read model over
 * the existing intelligence store. Every metric comes from stored records and
 * carries its evidence class; no universal intelligence score is produced.
 */
intelligenceRouter.get('/intelligence/effectiveness', async (req: Request, res: Response) => {
  const surfaceRaw = typeof req.query.surface === 'string' ? req.query.surface : undefined;
  const evidenceRaw = typeof req.query.evidenceClass === 'string' ? req.query.evidenceClass : undefined;
  if (surfaceRaw !== undefined && !EFFECTIVENESS_SURFACES.includes(surfaceRaw as EffectivenessSurface)) {
    fail(res, 400, `surface must be one of: ${EFFECTIVENESS_SURFACES.join(', ')}`, 'EFFECTIVENESS_INVALID');
    return;
  }
  if (evidenceRaw !== undefined && !EVIDENCE_CLASSES.includes(evidenceRaw as EvidenceClass)) {
    fail(res, 400, `evidenceClass must be one of: ${EVIDENCE_CLASSES.join(', ')}`, 'EFFECTIVENESS_INVALID');
    return;
  }
  const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : undefined;
  const limit = limitRaw !== undefined && Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : undefined;
  try {
    const view = await buildEffectivenessObservatory(serverIntelligenceStore, {
      scope: memoryTagFor(actor(req)),
      ...(surfaceRaw !== undefined ? { surface: surfaceRaw as EffectivenessSurface } : {}),
      ...(evidenceRaw !== undefined ? { evidenceClass: evidenceRaw as EvidenceClass } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(view);
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message.slice(0, 200) : 'effectiveness view unavailable', 'EFFECTIVENESS_FAILED');
  }
});

intelligenceRouter.post('/intelligence/consensus', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (question.length < 3) {
    fail(res, 400, 'question is required', 'CONSENSUS_INVALID');
    return;
  }
  if (question.length > MAX_QUESTION_CHARS) {
    fail(res, 400, `question is limited to ${MAX_QUESTION_CHARS} characters`, 'CONSENSUS_INVALID');
    return;
  }

  let evidence;
  try {
    evidence = parseEvidence(body.evidence);
  } catch (error) {
    fail(res, 400, error instanceof Error ? error.message : String(error), 'CONSENSUS_INVALID');
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await collectConsensus(actor(req), { question, evidence }, { signal: controller.signal });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(response);
  } catch (error) {
    if (error instanceof ConsensusUnavailableError) {
      fail(res, 409, error.message, 'CONSENSUS_UNAVAILABLE');
      return;
    }
    fail(res, 502, error instanceof Error ? error.message.slice(0, 300) : 'review failed', 'CONSENSUS_FAILED');
  } finally {
    clearTimeout(timer);
  }
});
