/**
 * One matcher behind every model search: the picker's catalog list, the
 * settings list, and the composer's command menu.
 *
 * Model names are a mess of punctuation nobody reproduces faithfully — dots in
 * "3.5", slashes in "openai/gpt-4", dashes in "gpt-4o-mini" — so the shape of a
 * name is normalized rather than guessed at. Predictable, not fuzzy: "GPT-4",
 * "GPT 4" and "gpt4" all land on GPT-4 while a typo ("gtp4") finds nothing.
 *
 * Derived from Whirl's `apps/v2/lib/model-search.ts` (MIT, Copyright (c) 2026
 * Anterra), adapted to ap-chat's `ComposerModel` (the provider display name is
 * carried as `company`). The normalization is cached per model because this
 * runs on every keystroke: folding ~90 catalogs' worth of names per character
 * cost thirty times the naive substring scan it replaced.
 */

import type { ComposerModel } from "./models";

/** Punctuation inside a model name carries no meaning for search. */
const SEPARATORS = /[\s\-_./:+,()[\]\\]+/g;
const DIACRITICS = /[\u0300-\u036f]/g;
const NON_ASCII = /[\u0080-\uffff]/;
const NEEDS_FOLD = /[^\da-z]/;
const EMPTY_TERMS: readonly string[] = [];

/** Lowercase, drop accents, flatten every run of punctuation to one space. */
export function foldText(value: string): string {
  const lower = value.toLowerCase();
  if (!NEEDS_FOLD.test(lower)) return lower;
  const normalized = NON_ASCII.test(lower) ? lower.normalize("NFD").replace(DIACRITICS, "") : lower;
  return normalized.replace(SEPARATORS, " ").trim();
}

interface Folded {
  text: string;
  /** Same text with the spaces closed up, so "gpt6.1" reaches "GPT 6.1". */
  squashed: string;
  /** Space-prefixed single-word needle for word-prefix checks without array splitting. */
  spNeedle: string;
  /** Query terms, precomputed once instead of per compared field. */
  terms: readonly string[];
}

function fold(value: string): Folded {
  const text = foldText(value);
  if (!text) {
    return { text: "", squashed: "", spNeedle: "", terms: EMPTY_TERMS };
  }
  const hasSpace = text.includes(" ");
  if (!hasSpace) {
    return { text, squashed: text, spNeedle: ` ${text}`, terms: EMPTY_TERMS };
  }
  return {
    text,
    squashed: text.replace(/ /g, ""),
    spNeedle: "",
    terms: text.split(" "),
  };
}

interface FoldedField {
  text: string;
  squashed: string;
  weight: number;
}

interface FoldedModel {
  model: ComposerModel;
  legacy: boolean;
  allSquashed: string;
  fields: FoldedField[];
}

/* Composer models are rebuilt only when the catalog or availability changes, so
   a weak cache holds every live model and drops removed ones with them. */
const foldedModels = new WeakMap<ComposerModel, FoldedModel>();
const catalogCache = new WeakMap<ComposerModel[], { length: number; entries: FoldedModel[] }>();

const NAME_WEIGHT = 1;
const FULL_NAME_WEIGHT = 0.98;
const COMPANY_WEIGHT = 0.8;
const ALIAS_WEIGHT = 0.75;

function foldedModel(model: ComposerModel): FoldedModel {
  const cached = foldedModels.get(model);
  if (cached) return cached;

  const fields: FoldedField[] = [];
  const seenText = new Set<string>();
  const squashedParts: string[] = [];
  const add = (value: string | undefined, weight: number) => {
    if (!value) return;
    const text = foldText(value);
    if (!text || seenText.has(text)) return;
    seenText.add(text);
    const squashed = text.includes(" ") ? text.replace(/ /g, "") : text;
    fields.push({ text, squashed, weight });
    squashedParts.push(squashed);
  };

  add(model.name, NAME_WEIGHT);
  add(model.fullName, FULL_NAME_WEIGHT);
  add(model.company, COMPANY_WEIGHT);
  add(model.provider, COMPANY_WEIGHT);
  for (let i = 0; i < model.aliases.length; i++) add(model.aliases[i], ALIAS_WEIGHT);

  const entry: FoldedModel = {
    model,
    legacy: Boolean(model.legacy),
    allSquashed: squashedParts.join("\n"),
    fields,
  };
  foldedModels.set(model, entry);
  return entry;
}

function compiledCatalog(models: ComposerModel[]): FoldedModel[] {
  const cached = catalogCache.get(models);
  if (cached && cached.length === models.length) return cached.entries;
  const entries = new Array<FoldedModel>(models.length);
  for (let i = 0; i < models.length; i++) {
    entries[i] = foldedModel(models[i]);
  }
  catalogCache.set(models, { length: models.length, entries });
  return entries;
}

const EXACT = 100;
const SQUASHED_EXACT = 95;
const PREFIX = 85;
const WORD_PREFIX = 70;
const SQUASHED_PREFIX = 60;
const SUBSTRING = 45;
const SQUASHED_SUBSTRING = 35;
const ALL_TERMS = 25;
const NO_MATCH = 0;

/** How well one already-folded string answers an already-folded query. */
function scoreFolded(text: FoldedField, needle: Folded): number {
  if (!needle.text || !text.text) return NO_MATCH;
  const fText = text.text;
  const nText = needle.text;
  if (fText === nText) return EXACT;
  const fSquashed = text.squashed;
  const nSquashed = needle.squashed;
  if (fSquashed === nSquashed) return SQUASHED_EXACT;
  if (fText.startsWith(nText)) return PREFIX;

  /* Words in folded text are separated by single spaces, so any post-first
     word prefix matches iff `' ' + needle` occurs in the folded text. */
  if (needle.spNeedle && fText.includes(needle.spNeedle)) return WORD_PREFIX;
  if (fSquashed.startsWith(nSquashed)) return SQUASHED_PREFIX;
  if (fText.includes(nText)) return SUBSTRING;
  if (fSquashed.includes(nSquashed)) return SQUASHED_SUBSTRING;

  const terms = needle.terms;
  if (terms.length > 0) {
    for (let i = 0; i < terms.length; i++) {
      if (!fSquashed.includes(terms[i])) return NO_MATCH;
    }
    return ALL_TERMS;
  }
  return NO_MATCH;
}

/** How well one string answers a query, 0 for not at all. */
export function scoreText(haystack: string, query: string): number {
  const f = foldText(haystack);
  if (!f) return NO_MATCH;
  return scoreFolded(
    { text: f, squashed: f.includes(" ") ? f.replace(/ /g, "") : f, weight: 1 },
    fold(query),
  );
}

/** Retired models still answer a search — they just yield to the current
 *  lineup. An exact hit on a retired model still beats a loose hit on a
 *  current one. */
const LEGACY_PENALTY = 25;

function scoreCompiledModel(entry: FoldedModel, needle: Folded): number {
  const checkKey = needle.terms.length > 0 ? needle.terms[0] : needle.squashed;
  if (!entry.allSquashed.includes(checkKey)) return NO_MATCH;

  let best = NO_MATCH;
  let exact = false;
  const fields = entry.fields;
  for (let i = 0; i < fields.length; i++) {
    if (best >= EXACT && !entry.legacy) break;
    const field = fields[i];
    if (best >= EXACT * field.weight && !entry.legacy) break;
    const raw = scoreFolded(field, needle);
    if (raw === NO_MATCH) continue;
    if (raw === EXACT || raw === SQUASHED_EXACT) exact = true;
    const weighted = raw * field.weight;
    if (weighted > best) best = weighted;
  }

  if (best === NO_MATCH) return NO_MATCH;
  if (exact || !entry.legacy) return best;
  return best - LEGACY_PENALTY > 1 ? best - LEGACY_PENALTY : 1;
}

export function scoreModel(model: ComposerModel, query: string): number {
  return scoreCompiledModel(foldedModel(model), fold(query));
}

/**
 * The models a query matches, best first. Ties keep catalog order, so the list
 * never reshuffles between keystrokes that score the same. An empty query
 * returns the input untouched.
 */
export function searchModels(models: ComposerModel[], query: string): ComposerModel[] {
  if (!query.trim()) return models;
  const needle = fold(query);
  if (!needle.text) return [];

  const entries = compiledCatalog(models);
  const scored: Array<{ model: ComposerModel; index: number; score: number }> = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const score = scoreCompiledModel(entry, needle);
    if (score > NO_MATCH) scored.push({ model: entry.model, index, score });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const result = new Array<ComposerModel>(scored.length);
  for (let i = 0; i < scored.length; i++) result[i] = scored[i].model;
  return result;
}
