/**
 * Domain-specific evidence profiles.
 *
 * Generic relevance and citation counts cannot compare a MEG sentence decoder
 * in healthy volunteers with an intracortical speech prosthesis in a person
 * with ALS. This module extracts comparable dimensions for BCI research and
 * refuses to call unlike experiments directly comparable.
 */

import type {
  ClaimStatus,
  ConfidenceBasis,
  EvidenceProfile,
  EvidenceStrength,
  EvidenceType,
  Independence,
  PeerReviewStatus,
  ResearchSource,
  ResearchSourceType,
} from './types';

export const BCI_EVALUATION_CRITERIA = [
  'character error rate',
  'word error rate',
  'decoding accuracy',
  'latency',
  'information transfer rate',
  'control accuracy',
  'cohort size',
  'modality',
  'invasive vs noninvasive',
  'clinical applicability',
  'long-term reliability',
  'safety and usability',
  'replication and external validation',
] as const;

export const GENERAL_EVALUATION_CRITERIA = [
  'main result',
  'methodology',
  'study population or scope',
  'limitations',
  'replication or independent confirmation',
] as const;

export function detectResearchDomain(objective: string): 'bci' | 'general' {
  return /\b(?:brain[- ]computer(?:\s+interface)?|BCIs?|neural\s+interfaces?|neuroprosthes\w*|intracortical|ECoG|electrocorticograph\w*|MEG\s+decod\w*|EEG\s+(?:decod\w*|interface)|spelling\s+interface|speech\s+neuroprosthes\w*)\b/i.test(objective)
    ? 'bci'
    : 'general';
}

const MODALITY_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['intracortical', /\b(?:intracortical|microelectrode\s+array|Utah\s+array|intracortical\s+BCI)\b/i],
  ['ECoG', /\b(?:ECoG|electrocorticograph\w*|subdural\s+grid)\b/i],
  ['MEG', /\b(?:MEG|magnetoencephalograph\w*)\b/i],
  ['EEG', /\b(?:EEG|electroencephalograph\w*)\b/i],
  ['fMRI', /\b(?:fMRI|functional\s+MRI)\b/i],
  ['fNIRS', /\b(?:fNIRS|functional\s+near[- ]infrared)\b/i],
  ['speech neuroprosthesis', /\b(?:speech\s+neuroprosthes\w*|speech\s+decod\w*|neuroprosthesis)\b/i],
  ['spelling interface', /\b(?:spelling\s+interface|P300\s+speller|SSVEP)\b/i],
];

function numericMatch(text: string, patterns: readonly RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match[0].trim();
  }
  return undefined;
}

function parseNumberWord(value: string): number | undefined {
  const asNumber = Number(value);
  if (Number.isFinite(asNumber)) return asNumber;
  const words: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  };
  return words[value.toLowerCase()];
}

/**
 * Extract structured BCI dimensions from a claim and its supporting passage.
 * Unknown values stay unknown; nothing is inferred from the absence of text.
 */
export function extractBciEvidenceProfile(text: string): EvidenceProfile {
  const lower = text.toLowerCase();
  const metrics: Record<string, string | number> = {};
  const limitations: string[] = [];

  const cer = numericMatch(text, [
    /(?:character|char(?:acter)?)\s+error\s+rate(?:\s*\(CER\))?\s*(?:of|was|is|:|=)?\s*(\d+(?:\.\d+)?)\s*%/i,
    /CER\s*(?:of|was|is|:|=)?\s*(\d+(?:\.\d+)?)\s*%/i,
  ]);
  if (cer) {
    const value = /(\d+(?:\.\d+)?)\s*%/.exec(cer);
    if (value) metrics.characterErrorRate = `${value[1]}%`;
  }
  const wer = numericMatch(text, [
    /(?:word|word[- ]level)\s+error\s+rate(?:\s*\(WER\))?\s*(?:of|was|is|:|=)?\s*(\d+(?:\.\d+)?)\s*%/i,
    /\bWER\s*(?:of|was|is|:|=)?\s*(\d+(?:\.\d+)?)\s*%/i,
  ]);
  if (wer) {
    const value = /(\d+(?:\.\d+)?)\s*%/.exec(wer);
    if (value) metrics.wordErrorRate = `${value[1]}%`;
  }
  const accuracy = numericMatch(text, [
    /(?:decoding|classification|control|spelling)\s+accuracy(?:\s+of|\s+was|\s+is|:|=)?\s*(\d+(?:\.\d+)?)\s*%/i,
    /accuracy\s+(?:of|was|is|:|=)\s*(\d+(?:\.\d+)?)\s*%/i,
  ]);
  if (accuracy) {
    const value = /(\d+(?:\.\d+)?)\s*%/.exec(accuracy);
    if (value) metrics.decodingAccuracy = `${value[1]}%`;
  }
  const latency = numericMatch(text, [
    /latency(?:\s+of|\s+was|\s+is|:|=)?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?)\b/i,
    /(\d+(?:\.\d+)?)\s*(ms|milliseconds?)\s+latency/i,
  ]);
  if (latency) {
    const number = /(\d+(?:\.\d+)?)/.exec(latency)?.[1];
    const unit = /(ms|millisecond|s\b|second)/i.exec(latency)?.[1]?.toLowerCase() ?? '';
    if (number) {
      const ms = unit.startsWith('s') ? Number(number) * 1000 : Number(number);
      metrics.latencyMs = ms;
      metrics.latency = `${number} ${unit.startsWith('s') ? 's' : 'ms'}`;
    }
  }
  const itr = numericMatch(text, [
    /information\s+transfer\s+rate(?:\s*\(ITR\))?\s*(?:of|was|is|:|=)?\s*(\d+(?:\.\d+)?)\s*(bits?\s*(?:\/|per)\s*min(?:ute)?|bpm)/i,
    /\bITR\s*(?:of|was|is|:|=)?\s*(\d+(?:\.\d+)?)\s*(bits?\s*(?:\/|per)\s*min(?:ute)?|bpm)/i,
  ]);
  if (itr) {
    const value = /(\d+(?:\.\d+)?)\s*(bits?[^,.;\n]{0,20}|bpm)/i.exec(itr);
    if (value) metrics.informationTransferRate = `${value[1]} bits/min`;
  }

  const cohortMatch = /(\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty|fifty)\s+(participants?|patients?|subjects?|volunteers?|individuals?|people)\b/i.exec(text);
  let cohort: string | undefined;
  if (cohortMatch) {
    const count = parseNumberWord(cohortMatch[1]!);
    cohort = `${count ?? cohortMatch[1]} ${cohortMatch[2]!.toLowerCase()}`;
    if (count !== undefined) metrics.cohortSize = count;
  } else if (/\bsingle\s+(?:participant|patient|subject|case)\b/i.test(text)) {
    cohort = 'single participant';
    metrics.cohortSize = 1;
  }
  const population = numericMatch(text, [
    /\b(?:people|patients|participants|individuals)\s+with\s+(?:ALS|amyotrophic\s+lateral\s+sclerosis|tetraplegia|quadriplegia|locked[- ]in\s+syndrome|stroke|paralysis)\b/i,
    /\b(?:ALS|locked[- ]in|tetraplegi\w*|healthy\s+(?:volunteers?|participants?|adults?))\b/i,
  ]);
  if (population) metrics.population = population;

  let modality: string | undefined;
  for (const [name, pattern] of MODALITY_PATTERNS) {
    if (pattern.test(text)) {
      modality = name;
      break;
    }
  }
  const invasive = modality
    ? (['intracortical', 'ECoG', 'speech neuroprosthesis'].includes(modality) ? 'invasive' : 'noninvasive')
    : /\b(?:non-?invasive)\b/i.test(text)
      ? 'noninvasive'
      : /\b(?:invasive|implanted|implant)\b/i.test(text)
        ? 'invasive'
        : 'unknown';
  if (modality) metrics.modality = modality;
  if (invasive !== 'unknown') metrics.approach = invasive;

  if (/\b(?:FID|Fr[eé]chet\s+Inception\s+Distance)\b/i.test(text)) {
    limitations.push('FID is an image-generation metric, not a BCI performance metric.');
  }
  if (/\b(?:simulat\w*|synthetic|offline\s+decod\w*|computational\s+model|in\s+silico|exploratory\s+algorithm)\b/i.test(text)) {
    limitations.push('Computational or exploratory result; not a clinical outcome.');
  }
  if (/\b(?:healthy\s+(?:volunteers?|participants?|adults?))\b/i.test(text)) {
    limitations.push('Tested in healthy volunteers, not a clinical population.');
  }
  if (/\b(?:small\s+sample|single\s+(?:participant|patient|subject|case)|pilot\s+study|feasibility)\b/i.test(text)) {
    limitations.push('Small or pilot cohort; external validity is limited.');
  }
  if (/\b(?:no\s+significant\s+difference|not\s+significant|failed\s+to\s+improve|did\s+not\s+improve|no\s+improvement)\b/i.test(text)) {
    limitations.push('Reported result is null or negative; do not describe it as an advance.');
  }
  if (/\b(?:offline|retrospective|post\s+hoc)\b/i.test(text)) {
    limitations.push('Offline or retrospective analysis, not prospective online control.');
  }

  const subsection = /\b(?:long[- ]term|chronic|months?\s+of\s+use|home\s+use|stability)\b/i.test(text);
  const clinical = /\b(?:clinical|patients?|implanted|home\s+use|daily\s+life|quality\s+of\s+life|assistive)\b/i.test(text);
  const safety = /\b(?:adverse\s+events?|safety|usability|user\s+burden|training\s+time)\b/i.test(text);
  const replication = /\b(?:replicat\w*|external\s+validation|independent\s+cohort|multi[- ]?center|multicenter)\b/i.test(text);

  return {
    domain: 'bci',
    criteria: BCI_EVALUATION_CRITERIA,
    metrics,
    ...(modality ? { modality } : {}),
    ...(invasive !== 'unknown' ? { invasive } : {}),
    ...(cohort ? { cohort } : {}),
    clinicalApplicability: clinical
      ? (/\b(?:clinical\s+trial|home\s+use|implanted|patients?)\b/i.test(text) ? 'clinical or patient-facing' : 'potential')
      : 'not established',
    limitations: [
      ...limitations,
      ...(subsection ? [] : []),
      ...(replication ? [] : ['No external replication reported in this passage.']),
      ...(safety ? [] : ['Safety and usability outcomes are not reported in this passage.']),
      ...(subsection && /\b(?:long[- ]term|chronic)\b/i.test(text) ? [] : ['Long-term reliability is not established in this passage.']),
    ],
    ...(clinical ? { clinicalApplicability: 'clinical or patient-facing' } : {}),
    ...(safety ? {} : {}),
    ...(replication ? {} : {}),
  };
}

export function buildEvidenceProfile(text: string, objective: string): EvidenceProfile {
  if (detectResearchDomain(objective) === 'bci') return extractBciEvidenceProfile(text);
  return {
    domain: 'general',
    criteria: GENERAL_EVALUATION_CRITERIA,
    metrics: {},
    limitations: /\b(?:simulat\w*|preprint|abstract\s+only)\b/i.test(text)
      ? ['Limited or non-primary evidence is described in this passage.']
      : [],
  };
}

/**
 * Do not declare one experiment universally superior when the modality,
 * population or scientific question differs.
 */
export function compareEvidenceProfiles(
  a: EvidenceProfile,
  b: EvidenceProfile,
): { comparable: boolean; reason: string; sharedCriteria: string[] } {
  if (a.domain !== b.domain) {
    return { comparable: false, reason: 'Profiles evaluate different domains.', sharedCriteria: [] };
  }
  const sharedCriteria = a.criteria.filter((criterion) => b.criteria.includes(criterion));
  if (a.domain === 'general') {
    return { comparable: true, reason: 'Same general evidence criteria.', sharedCriteria };
  }
  const modalityConflict = Boolean(a.modality && b.modality && a.modality !== b.modality);
  const populationA = String(a.metrics.population ?? '');
  const populationB = String(b.metrics.population ?? '');
  const populationConflict = Boolean(populationA && populationB && populationA !== populationB);
  const approachConflict = Boolean(a.invasive && b.invasive && a.invasive !== 'unknown' && b.invasive !== 'unknown' && a.invasive !== b.invasive);
  if (modalityConflict || populationConflict || approachConflict) {
    const reasons: string[] = [];
    if (modalityConflict) reasons.push(`different modalities (${a.modality} vs ${b.modality})`);
    if (approachConflict) reasons.push(`different approaches (${a.invasive} vs ${b.invasive})`);
    if (populationConflict) reasons.push(`different populations (${populationA} vs ${populationB})`);
    return {
      comparable: false,
      reason: `Not directly comparable: ${reasons.join('; ')}. Compare only on shared criteria (${sharedCriteria.slice(0, 4).join(', ')}).`,
      sharedCriteria,
    };
  }
  return { comparable: true, reason: 'Same modality and population class; compare on shared criteria.', sharedCriteria };
}

export interface EvidenceClassificationInput {
  readonly statement: string;
  readonly excerpt?: string;
  readonly source?: Pick<ResearchSource, 'peerReviewStatus' | 'fullTextRetrieved' | 'sourceType' | 'venue' | 'publishedAt'>;
  readonly status?: ClaimStatus;
}

export function classifyEvidenceType(input: EvidenceClassificationInput): EvidenceType {
  const text = `${input.statement} ${input.excerpt ?? ''}`;
  if (/\b(?:replicat\w*|external\s+validation|reproduc\w*)\b/i.test(text)) return 'replication';
  if (/\b(?:meta[- ]analysis|systematic\s+review|literature\s+review|review\s+of)\b/i.test(text)) return 'review';
  if (/\b(?:simulat\w*|computational\s+model|synthetic\s+data|in\s+silico|offline\s+decod\w*|exploratory\s+algorithm)\b/i.test(text)) return 'computational';
  if (/\b(?:clinical\s+trial|patients?\s+with|implanted\s+in|randomi[sz]ed|cohort\s+of\s+patients|clinical\s+study)\b/i.test(text)) return 'clinical';
  if (/\b(?:observational|survey|laboratory\s+study|longitudinal|case\s+series)\b/i.test(text)) return 'observational';
  if (/\b(?:we\s+propose|theoretical|framework|conceptual|hypothesi[sz]e)\b/i.test(text) && !/\b(?:participants?|experiment|measured|achieved)\b/i.test(text)) return 'theoretical';
  if (/\b(?:participants?|subjects?|volunteers?|experiment|we\s+recorded|decoded|achieved|accuracy|error\s+rate|latency)\b/i.test(text)) return 'direct_experimental';
  if (input.source?.peerReviewStatus === 'preprint') return 'preprint';
  return 'unknown';
}

export function classifyEvidenceStrength(input: {
  readonly status?: ClaimStatus;
  readonly evidenceType: EvidenceType;
  readonly peerReviewStatus?: PeerReviewStatus;
  readonly fullTextRetrieved?: boolean;
  readonly independence?: Independence;
  readonly independentOrigins?: number;
  readonly sourceType?: ResearchSourceType;
  readonly limitations?: readonly string[];
}): EvidenceStrength {
  if (input.status === 'unresolved' || input.status === 'proposed' || input.status === 'refuted') return 'none';
  if (input.sourceType === 'aggregator') return 'weak';
  if (input.status === 'contested') return 'weak';
  const structural = Boolean(input.fullTextRetrieved) && input.evidenceType !== 'unknown';
  const peer = input.peerReviewStatus === 'peer_reviewed';
  const origins = input.independentOrigins ?? 1;
  if (peer && structural && (origins >= 2 || input.evidenceType === 'clinical' || input.evidenceType === 'replication') && (input.limitations?.length ?? 0) < 3) {
    return 'strong';
  }
  if ((peer && structural) || (origins >= 2 && structural && input.evidenceType !== 'preprint' && input.evidenceType !== 'theoretical')) {
    return 'moderate';
  }
  return 'weak';
}

export function buildConfidenceBasis(input: {
  readonly passageSupport: number;
  readonly independentOrigins: number;
  readonly sourceAccessible: boolean;
  readonly peerReviewStatus?: PeerReviewStatus;
  readonly relevance: number;
  readonly evidenceType?: EvidenceType;
}): ConfidenceBasis {
  const peer = input.peerReviewStatus ?? 'unknown';
  return {
    method: 'evidence_strength_v1',
    passageSupport: Math.max(0, Math.min(1, input.passageSupport)),
    independentOrigins: Math.max(0, input.independentOrigins),
    sourceAccessible: input.sourceAccessible,
    peerReviewStatus: peer,
    relevance: Math.max(0, Math.min(1, input.relevance)),
    explanation: [
      'Deterministic evidence-strength heuristic, not a calibrated probability.',
      `passageSupport=${input.passageSupport.toFixed(2)}`,
      `independentOrigins=${input.independentOrigins}`,
      `sourceAccessible=${input.sourceAccessible}`,
      `peerReview=${peer}`,
      `relevance=${input.relevance.toFixed(2)}`,
      ...(input.evidenceType ? [`evidenceType=${input.evidenceType}`] : []),
    ].join('; '),
  };
}

export function extractClaimLimitations(
  qualifications: readonly string[],
  source: Pick<ResearchSource, 'peerReviewStatus' | 'fullTextRetrieved' | 'sourceType' | 'publishedAt' | 'independence'> | undefined,
  profile: EvidenceProfile | undefined,
  evidenceType: EvidenceType,
): string[] {
  const out = new Set<string>(qualifications.map((item) => item.trim()).filter(Boolean));
  if (source) {
    if (source.peerReviewStatus === 'preprint') out.add('Preprint: not yet peer-reviewed.');
    if (source.peerReviewStatus === 'unknown') out.add('Peer-review status is unknown.');
    if (source.fullTextRetrieved === false) out.add('Full text was not retrieved; based on a snippet or abstract.');
    if (source.sourceType === 'aggregator') out.add('Aggregator copy; the original publication was not verified.');
    if (source.independence === 'shared_origin') out.add('Shares an origin with another source; not independent corroboration.');
    if (!source.publishedAt) out.add('Publication date could not be verified.');
  }
  if (evidenceType === 'computational') out.add('Computational or simulated evidence; not a clinical result.');
  if (evidenceType === 'theoretical') out.add('Theoretical proposal without direct experimental confirmation.');
  if (evidenceType === 'observational') out.add('Observational evidence; causality is not established.');
  if (profile) {
    for (const limitation of profile.limitations) out.add(limitation);
  }
  return [...out];
}
