/**
 * Deterministic response-quality evaluation.
 *
 * Measures whether the final output satisfies the user's actual request
 * without rewarding length or ceremony. Used by regression tests and the
 * frozen evaluation suite; never relies on a model's self-assessment.
 */

import type { OutputContract, ResponseQualityReport, TaskIntent } from './types';
import { outputContractFor } from './contracts';
import { findControlPlaneTerms, findDiagnosticFooterMarkers } from './planning-isolation';

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'this', 'that', 'these', 'those', 'it', 'its', 'as', 'at', 'by', 'from', 'about',
  'into', 'over', 'after', 'before', 'should', 'must', 'will', 'would', 'can', 'could', 'may', 'might',
  'i', 'you', 'we', 'they', 'he', 'she', 'my', 'your', 'our', 'their', 'me', 'us', 'them', 'please',
  'make', 'need', 'want', 'using', 'use', 'also', 'then', 'than', 'so', 'if', 'when', 'what', 'how',
]);

function contentTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) ?? [];
  const out = new Set<string>();
  for (const token of tokens) {
    if (!STOPWORDS.has(token)) out.add(token.replace(/s$/, ''));
  }
  return out;
}

function overlapRatio(needle: string, haystack: Set<string>): number {
  const tokens = contentTokens(needle);
  if (tokens.size === 0) return 1;
  let hits = 0;
  for (const token of tokens) if (haystack.has(token)) hits += 1;
  return hits / tokens.size;
}

const ATTRIBUTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:you|the user)\s+(?:asked\s+for|requested|required|specified|wanted|said(?:\s+that)?|mandated|demanded)\s+([^.;\n]{4,160})/gi,
  /\b(?:per|as)\s+your\s+(?:requirements?|instructions?|constraints?|specification)\s*,?\s*([^.;\n]{4,160})/gi,
  /\byour\s+(?:requirements?|constraints?|specifications?)\s+(?:are|include|were|state)\s*:?\s*([^.;\n]{4,160})/gi,
];

const NUMBER_WORDS = new Set([
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'twenty', 'thirty', 'fifty', 'hundred', 'thousand', 'million', 'dozen', 'half', 'twice', 'double', 'triple',
]);

const STRONG_MODAL = /\b(?:exactly|precisely|must|required|mandatory|at\s+least|no\s+more\s+than|maximum|minimum)\b/i;

/**
 * Specific, checkable details in a requirement claim (quantities, counts) that
 * the task never supplied. Shared topic words like "colony" or "sci-fi" are
 * not evidence that the user asked for the invented specifics around them.
 */
function inventedDetails(claim: string, task: string, taskTokens: Set<string>): string[] {
  const invented: string[] = [];
  const taskNumbers = new Set(task.match(/\d+(?:[.,]\d+)?/g) ?? []);
  for (const number of claim.match(/\d+(?:[.,]\d+)?/g) ?? []) {
    if (!taskNumbers.has(number)) invented.push(number);
  }
  for (const token of contentTokens(claim)) {
    if (NUMBER_WORDS.has(token) && !taskTokens.has(token)) invented.push(token);
  }
  return invented;
}

/**
 * Find claims in the output that attribute a requirement to the user when the
 * current task never contained that requirement.
 */
export function detectFalseUserAttribution(task: string, output: string): string[] {
  const taskTokens = contentTokens(task);
  const found: string[] = [];
  for (const pattern of ATTRIBUTION_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(output)) !== null) {
      const claim = (match[1] ?? '').trim();
      if (claim.length < 8) continue;
      // A false attribution carries a concrete requirement the user never
      // stated: an invented quantity, or a strong constraint with no lexical
      // support in the task at all.
      const invented = inventedDetails(claim, task, taskTokens);
      const unsupportedConstraint = STRONG_MODAL.test(claim) && overlapRatio(claim, taskTokens) < 0.15;
      if (invented.length > 0 || unsupportedConstraint) {
        found.push(match[0].trim().slice(0, 160));
      }
    }
  }
  return Array.from(new Set(found));
}

function contractViolationsFor(contract: OutputContract, output: string): string[] {
  const violations: string[] = [];
  if (!contract.allowRequirementsMatrix && /\brequirements?\s+(?:matrix|table)\b|^#{1,6}\s*Requirements?\b/im.test(output)) {
    violations.push('requirements matrix/section in a task that did not ask for one');
  }
  if (!contract.allowAssumptionsTable && /\bassumptions?\s+(?:table|matrix)\b|^#{1,6}\s*Assumptions?\b/im.test(output)) {
    violations.push('assumptions table/section in a task that did not ask for one');
  }
  if (contract.intent === 'creative_writing') {
    const reportHeadings = /^#{1,6}\s*(?:requirements?|assumptions?|trade-?offs?|implementation plan|pseudocode|verification|finalization|success criteria|risks?|constraints?)\b/im;
    if (reportHeadings.test(output)) violations.push('technical report headings inside a creative deliverable');
    if (/\b(?:the user requested|as requested by the user|requirements analysis|acceptance criteria)\b/i.test(output)) {
      violations.push('report-style meta language inside a creative deliverable');
    }
  }
  return violations;
}

function requestedLengthBounds(task: string, contract: OutputContract): { min: number; max: number } {
  const lower = task.toLowerCase();
  if (/\b(?:one|a single|1)\s+sentence\b/.test(lower)) return { min: 1, max: 500 };
  if (/\b(?:one|a single|1)\s+paragraph\b/.test(lower)) return { min: 1, max: 1600 };
  if (/\b(?:short|brief|concise|quick)\b/.test(lower)) return { min: 1, max: 1800 };
  if (contract.intent === 'creative_writing') return { min: 1, max: 6000 };
  if (contract.intent === 'conversation' || contract.intent === 'explanation_tutoring' || contract.intent === 'simple_factual_explanation') return { min: 1, max: 8000 };
  return { min: 1, max: 60000 };
}

export interface EvaluateResponseInput {
  readonly task: string;
  readonly intent: TaskIntent;
  readonly output: string;
  readonly contract?: OutputContract;
  /** Optional context that must not leak into the output. */
  readonly forbiddenTerms?: readonly string[];
}

export function evaluateResponseQuality(input: EvaluateResponseInput): ResponseQualityReport {
  const contract = input.contract ?? outputContractFor(input.intent);
  const output = input.output ?? '';
  const trimmed = output.trim();

  const internalLeakage = findControlPlaneTerms(output).map((match) => match.match);
  const leakedDiagnostics = findDiagnosticFooterMarkers(output).map((match) => match.match);
  const falseUserAttribution = detectFalseUserAttribution(input.task, output);
  const contractViolations = contractViolationsFor(contract, output);

  if (input.forbiddenTerms) {
    for (const term of input.forbiddenTerms) {
      if (term && output.toLowerCase().includes(term.toLowerCase()) && !internalLeakage.includes(term)) {
        internalLeakage.push(term);
      }
    }
  }

  const hasDeliverable = trimmed.length >= 20;
  const bounds = requestedLengthBounds(input.task, contract);
  const lengthInBounds = trimmed.length >= bounds.min && trimmed.length <= bounds.max;

  let score = 1;
  score -= Math.min(0.4, internalLeakage.length * 0.15);
  score -= Math.min(0.3, leakedDiagnostics.length * 0.15);
  score -= Math.min(0.3, falseUserAttribution.length * 0.2);
  score -= Math.min(0.3, contractViolations.length * 0.15);
  if (!hasDeliverable) score -= 0.4;
  if (!lengthInBounds) score -= 0.1;
  score = Math.max(0, Math.min(1, Number(score.toFixed(3))));

  return {
    intent: input.intent,
    internalLeakage: Array.from(new Set(internalLeakage)),
    falseUserAttribution: Array.from(new Set(falseUserAttribution)),
    leakedDiagnostics: Array.from(new Set(leakedDiagnostics)),
    hasDeliverable,
    lengthChars: trimmed.length,
    lengthInBounds,
    contractViolations,
    score,
  };
}

/** Convenience predicate for tests: no integrity defect detected. */
export function isCleanReport(report: ResponseQualityReport): boolean {
  return report.internalLeakage.length === 0
    && report.falseUserAttribution.length === 0
    && report.leakedDiagnostics.length === 0
    && report.contractViolations.length === 0
    && report.hasDeliverable
    && report.lengthInBounds;
}
