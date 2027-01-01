/**
 * Single user-facing finalization path.
 *
 * Raw model output may contain internal control metadata or bracketed status
 * commentary. This helper removes only that machinery, then evaluates the
 * remaining deliverable against the task contract. It never appends generic
 * status lines.
 */

import type { OutputContract, ResponseQualityReport, TaskIntent } from './types';
import { classifyTaskIntent } from './intent';
import { contractForClassification, outputContractFor } from './contracts';
import { scrubInternalMetadata } from './planning-isolation';
import { evaluateResponseQuality } from './quality';

export interface FinalizeUserFacingResponseInput {
  readonly raw: string;
  readonly task: string;
  readonly intent?: TaskIntent;
  readonly hasDeliverable?: boolean;
  readonly forbiddenTerms?: readonly string[];
}

export interface FinalizedUserFacingResponse {
  readonly text: string;
  readonly removed: readonly string[];
  readonly quality: ResponseQualityReport;
  readonly contract: OutputContract;
  readonly intent: TaskIntent;
}

export function finalizeUserFacingResponse(input: FinalizeUserFacingResponseInput): FinalizedUserFacingResponse {
  const classification = classifyTaskIntent(input.task);
  const intent = input.intent ?? classification.intent;
  const contract = input.intent && input.intent !== classification.intent
    ? outputContractFor(input.intent)
    : contractForClassification(classification);

  const scrubbed = scrubInternalMetadata(input.raw ?? '', { intent });
  const text = scrubbed.text;
  const quality = evaluateResponseQuality({
    task: input.task,
    intent,
    output: text,
    contract,
    ...(input.forbiddenTerms ? { forbiddenTerms: input.forbiddenTerms } : {}),
  });

  return {
    text,
    removed: scrubbed.removed,
    quality,
    contract,
    intent,
  };
}
