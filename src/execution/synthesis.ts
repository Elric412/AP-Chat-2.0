/**
 * Model-assisted deliverable synthesis.
 *
 * The deterministic compiler is the only authority: a synthesiser proposes
 * file content, and that proposal is validated here (bounded paths, sizes and
 * count), merged into the structured request, and compiled again through the
 * exact same pipeline. Nothing about a model response can mark a run complete.
 *
 * A proposal is only accepted for a path the request already names, so a model
 * cannot invent extra artifacts or write outside the requested surface.
 */

import { compileTask, missingDeliverablePaths, type CompileInput, type CompileResult } from './compiler';

export interface SynthesisRequest {
  request: string;
  paths: readonly string[];
  questions: readonly string[];
  constraints: readonly string[];
}

/** Receives a bounded prompt and returns parsed JSON (or unparsed content). */
export type DeliverableSynthesizer = (request: SynthesisRequest, signal: AbortSignal) => Promise<unknown>;

export interface SynthesisProvenance {
  source: 'model';
  deliverables: number;
  paths: string[];
  omitted: string[];
  elapsedMs: number;
}

export interface SynthesisOptions {
  timeoutMs?: number;
  maxDeliverables?: number;
  maxContentBytes?: number;
  maxTotalBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PATH_LENGTH = 160;
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function safePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!value || value.length > MAX_PATH_LENGTH) return null;
  if (value.startsWith('/') || value.includes('\0')) return null;
  if (!SAFE_PATH.test(value)) return null;
  if (value.split('/').some((segment) => segment === '..' || segment === '')) return null;
  return value;
}

function matchesRequested(path: string, requested: readonly string[]): boolean {
  return requested.some((candidate) => path === candidate || path.endsWith(`/${candidate}`));
}

export interface SanitizedSynthesis {
  deliverables: Array<{ path: string; content: string }>;
  rejected: string[];
}

/**
 * Validate and bound a synthesiser response. Unknown fields and criteria are
 * deliberately dropped: a model does not get to define its own acceptance
 * checks. The compiler's deterministic file existence/execution criteria still
 * apply.
 */
export function sanitizeSynthesizedDeliverables(
  raw: unknown,
  requestedPaths: readonly string[],
  options: SynthesisOptions = {},
): SanitizedSynthesis {
  const maxDeliverables = Math.max(1, Math.min(24, options.maxDeliverables ?? 12));
  const maxContentBytes = Math.max(1_000, Math.min(4 * 1024 * 1024, options.maxContentBytes ?? 256 * 1024));
  const maxTotalBytes = Math.max(maxContentBytes, Math.min(8 * 1024 * 1024, options.maxTotalBytes ?? 512 * 1024));
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { deliverables?: unknown }).deliverables)
      ? (raw as { deliverables: unknown[] }).deliverables
      : [];
  const deliverables: SanitizedSynthesis['deliverables'] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const entry of entries) {
    if (deliverables.length >= maxDeliverables) {
      rejected.push(`more than ${maxDeliverables} deliverables`);
      break;
    }
    if (!entry || typeof entry !== 'object') {
      rejected.push('an entry was not an object');
      continue;
    }
    const item = entry as { path?: unknown; content?: unknown };
    const path = safePath(item.path);
    if (!path || !matchesRequested(path, requestedPaths)) {
      rejected.push(`path ${JSON.stringify(String(item.path ?? '').slice(0, 80))} was not requested`);
      continue;
    }
    if (seen.has(path)) {
      rejected.push(`duplicate path ${path}`);
      continue;
    }
    if (typeof item.content !== 'string' || item.content.trim().length === 0) {
      rejected.push(`${path} had no content`);
      continue;
    }
    const bytes = byteLength(item.content);
    if (bytes > maxContentBytes) {
      rejected.push(`${path} exceeded ${maxContentBytes} bytes`);
      continue;
    }
    if (totalBytes + bytes > maxTotalBytes) {
      rejected.push('total synthesized content exceeded the size limit');
      break;
    }
    seen.add(path);
    totalBytes += bytes;
    deliverables.push({ path, content: item.content });
  }

  return { deliverables, rejected: rejected.slice(0, 8) };
}

function failureWarning(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Model synthesis failed: ${message.slice(0, 300)}`;
}

/**
 * Compile, and only when the deterministic compiler asks for missing artifact
 * content, let the model propose it and recompile. Any synthesis failure leaves
 * the clarification intact instead of guessing.
 */
export async function compileWithSynthesis(
  input: CompileInput,
  synthesizer: DeliverableSynthesizer,
  options: SynthesisOptions = {},
): Promise<CompileResult> {
  const first = compileTask(input);
  if (first.status !== 'needs_clarification') return first;

  const paths = missingDeliverablePaths(input.request);
  if (paths.length === 0) return first;

  const startedAt = Date.now();
  const controller = new AbortController();
  const timeoutMs = Math.max(1_000, Math.min(120_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let proposed: unknown;
  try {
    proposed = await synthesizer(
      {
        request: input.request.request,
        paths,
        questions: first.problems,
        constraints: (input.request.constraints ?? []).map((constraint) => constraint.text),
      },
      controller.signal,
    );
  } catch (error) {
    return {
      ...first,
      warnings: [...first.warnings, failureWarning(error)],
    };
  } finally {
    clearTimeout(timer);
  }

  const sanitized = sanitizeSynthesizedDeliverables(proposed, paths, options);
  if (sanitized.deliverables.length === 0) {
    return {
      ...first,
      warnings: [
        ...first.warnings,
        sanitized.rejected.length > 0
          ? `Model synthesis produced no usable deliverables: ${sanitized.rejected.join('; ')}`
          : 'Model synthesis produced no usable deliverables.',
      ],
    };
  }

  const merged = [...(input.request.deliverables ?? []), ...sanitized.deliverables];
  const second = compileTask({
    ...input,
    request: { ...input.request, deliverables: merged },
  });
  const covered = new Set(sanitized.deliverables.map((item) => item.path));
  const omitted = paths.filter(
    (path) => ![...covered].some((candidate) => candidate === path || candidate.endsWith(`/${path}`)),
  );
  const warnings = [...second.warnings];
  if (omitted.length > 0) warnings.push(`Model synthesis omitted ${omitted.join(', ')}.`);
  if (sanitized.rejected.length > 0) warnings.push(`Ignored synthesized output: ${sanitized.rejected.join('; ')}`);
  if (second.status === 'compiled') {
    warnings.push(
      `Model proposed content for ${sanitized.deliverables.length} artifact(s); the deterministic compiler validated the resulting plan.`,
    );
  }

  return {
    ...second,
    warnings: [...new Set(warnings)],
    synthesis: {
      source: 'model',
      deliverables: sanitized.deliverables.length,
      paths: sanitized.deliverables.map((item) => item.path),
      omitted,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    },
  };
}
