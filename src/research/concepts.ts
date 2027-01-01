/**
 * Concept-distinction checks for scientific claims.
 *
 * A claim that equates an indirect measurement technique with a direct
 * electrophysiological one is a terminology error even when the quoted
 * sentence exists in the source. This check is deliberately narrow: it flags
 * only explicit equivalence or "measures X" statements across categories, and
 * never fires on a sentence that says the two are different.
 */

export interface ConceptConfusion {
  confused: boolean;
  reason?: string;
}

const ELECTRO = [
  'eeg', 'electroencephalograph\\w*', 'meg', 'magnetoencephalograph\\w*', 'ecog',
  'electrocorticograph\\w*', 'intracranial recording', 'single[- ]unit', 'multi[- ]unit',
  'local field potentials?', 'lfp', 'patch[- ]clamp', 'electrophysiolog\\w*', 'spike trains?',
  'neural spikes?', 'action potentials?', 'electrical activity', 'electrical recordings?',
].join('|');

const HEMODYNAMIC = [
  'fmri', 'functional magnetic resonance imaging', 'bold', 'blood[- ]oxygen[- ]level',
  'hemodynamic\\w*', 'pet', 'positron emission tomography', 'spect',
  'single[- ]photon emission', 'fnirs', 'cerebral blood flow', 'metabolic imaging',
].join('|');

const OPTICAL = [
  'calcium imaging', 'voltage imaging', 'two[- ]photon', 'fiber photometry', 'fluorescence imaging',
].join('|');

const NON_ELECTRO = `${HEMODYNAMIC}|${OPTICAL}`;
const NEGATION = /\b(?:not|isn't|aren't|never|unlike|rather than|whereas|while|different from|distinct from|contrast(?:ed)? with)\b/i;

const NON_ELECTRO_SUBJECT_ELECTRO_OBJECT = new RegExp(
  `\\b(?:${NON_ELECTRO})\\b[^.;]{0,60}?\\b(?:is|are|was|were|represents?|constitutes?|counts? as|provides?|measures?|records?|detects?|captures?)\\b[^.;]{0,50}?\\b(?:${ELECTRO})\\b`,
  'i',
);

const ELECTRO_SUBJECT_NON_ELECTRO_OBJECT = new RegExp(
  `\\b(?:${ELECTRO})\\b[^.;]{0,60}?\\b(?:is|are|was|were|measures?|records?|detects?|captures?|provides?)\\b[^.;]{0,50}?\\b(?:${HEMODYNAMIC})\\b`,
  'i',
);

const ELECTRO_CLASSIFICATION = new RegExp(
  `\\b(?:${HEMODYNAMIC})\\b[^.;]{0,40}?\\b(?:is|are)\\s+(?:a\\s+|an\\s+)?(?:direct\\s+)?(?:type|form|kind|method|technique|modality)?\\s*(?:of\\s+)?(?:${ELECTRO})\\b`,
  'i',
);

function firstModality(text: string, pattern: string): string | null {
  const match = new RegExp(`\\b(?:${pattern})\\b`, 'i').exec(text);
  return match ? match[0].toLowerCase() : null;
}

export function detectConceptConfusion(text: string): ConceptConfusion {
  const statement = text.replace(/\s+/g, ' ').trim();
  if (!statement) return { confused: false };
  for (const pattern of [NON_ELECTRO_SUBJECT_ELECTRO_OBJECT, ELECTRO_SUBJECT_NON_ELECTRO_OBJECT, ELECTRO_CLASSIFICATION]) {
    const match = pattern.exec(statement);
    if (!match) continue;
    const span = statement.slice(Math.max(0, match.index - 20), match.index + match[0].length + 20);
    if (NEGATION.test(span)) continue;
    const matched = match[0];
    const nonElectro = firstModality(matched, NON_ELECTRO);
    const electro = firstModality(matched, ELECTRO);
    if (!nonElectro || !electro) continue;
    const isHemodynamic = new RegExp(`^(?:${HEMODYNAMIC})$`, 'i').test(nonElectro);
    return {
      confused: true,
      reason: isHemodynamic
        ? `"${nonElectro}" is an indirect hemodynamic/metabolic technique, not the electrophysiological measurement "${electro}" described here.`
        : `"${nonElectro}" is an optical measurement, not the electrophysiological measurement "${electro}" described here.`,
    };
  }
  return { confused: false };
}
