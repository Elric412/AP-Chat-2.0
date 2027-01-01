/**
 * SKILL.md frontmatter parsing shared by the server loader and built-in
 * package discovery. Uses the `yaml` package (`core` schema, safe config) so
 * browser and server catalogs parse real-world YAML identically.
 *
 * Keeps three views:
 *   - `meta`: flat string map used by existing callers (back-compatible)
 *   - `data`: structured source metadata, preserving unknown upstream fields
 *   - `normalized`: official Agent Skills + ecosystem extension fields
 *
 * Critical invariant: `allowed-tools` and vendor extensions are NEVER executed
 * or treated as permission grants. The original SKILL.md is never rewritten.
 */

import { parseDocument } from 'yaml';

export type SkillFrontmatterDiagnosticSeverity = 'error' | 'warning' | 'info';

export type SkillFrontmatterDiagnosticCode =
  | 'yaml-syntax-error'
  | 'invalid-frontmatter-shape'
  | 'missing-required-field'
  | 'invalid-skill-name'
  | 'invalid-description'
  | 'allowed-tools-declaration'
  | 'vendor-extension-ignored'
  | 'deprecated-field';

export interface SkillFrontmatterDiagnostic {
  severity: SkillFrontmatterDiagnosticSeverity;
  code: SkillFrontmatterDiagnosticCode;
  message: string;
  field?: string;
  line?: number;
  column?: number;
}

export interface NormalizedSkillFrontmatter {
  name?: string;
  description?: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
  allowedTools: string[];
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  context?: string;
  agent?: string;
  model?: string;
  argumentHint?: string;
  arguments?: unknown;
  hooks?: unknown;
  whenToUse?: string;
  version?: string;
  category?: string;
  tags: string[];
  icon?: string;
  unknownFields: string[];
}

export interface ParsedSkillDocument {
  meta: Record<string, string>;
  body: string;
  /** Full structured frontmatter tree. Unknown fields are preserved as-is. */
  data: Record<string, unknown>;
  /** Normalized official Agent Skills + ecosystem fields. */
  normalized: NormalizedSkillFrontmatter;
  /** Validation & compatibility diagnostics with source positions when known. */
  diagnostics: SkillFrontmatterDiagnostic[];
}

const KNOWN_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
  'allowedTools',
  'disable-model-invocation',
  'disableModelInvocation',
  'user-invocable',
  'userInvocable',
  'context',
  'agent',
  'model',
  'argument-hint',
  'argumentHint',
  'arguments',
  'hooks',
  'when_to_use',
  'whenToUse',
  'version',
  'category',
  'tags',
  'icon',
  'dependencies',
  'requires',
  'activation',
  'triggers',
  'aliases',
  'alias',
  'negative-criteria',
  'negativeCriteria',
  'not-for',
  'notFor',
  'intended-requests',
  'intendedRequests',
  'requires-ui-intent',
  'requiresUiIntent',
  'related-skills',
  'relatedSkills',
  'conflicts-with',
  'conflictsWith',
  'phase',
  'requires-capabilities',
  'requiresCapabilities',
  'contextCostTokens',
  'context-cost-tokens',
  'autoSelect',
]);

const OFFICIAL_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function normalizeSkillDocument(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitFrontmatter(raw: string): { header: string; body: string; headerStartLine: number } | null {
  const normalized = normalizeSkillDocument(raw);
  const startMatch = normalized.match(/^[ \t]*---[ \t]*\n/);
  if (!startMatch) return null;
  const rest = normalized.slice(startMatch[0].length);
  const endMatch = rest.match(/\n---[ \t]*(?:\n|$)/);
  if (!endMatch || endMatch.index === undefined) return null;
  const headerStartLine = startMatch[0].split('\n').length;
  return {
    header: rest.slice(0, endMatch.index),
    body: rest.slice(endMatch.index + endMatch[0].length).replace(/^\n/, ''),
    headerStartLine,
  };
}

function stringifyMetaValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
  ) {
    return value.map(String).join(', ');
  }
  return undefined;
}

function toStringArray(value: unknown): string[] {
  if (typeof value === 'string') {
    return value
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
      }
    }
    return out;
  }
  return [];
}

function toOptionalString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === 'number') return String(value);
  return undefined;
}

function toOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return undefined;
}

function emptyNormalized(): NormalizedSkillFrontmatter {
  return {
    allowedTools: [],
    tags: [],
    unknownFields: [],
  };
}

function normalizeParsedData(
  data: Record<string, unknown>,
  diagnostics: SkillFrontmatterDiagnostic[],
): NormalizedSkillFrontmatter {
  const name = toOptionalString(data.name);
  const description = toOptionalString(data.description);
  const license = toOptionalString(data.license);
  const compatibility = toOptionalString(data.compatibility);
  const metadata = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
    ? (data.metadata as Record<string, unknown>)
    : undefined;
  const allowedTools = toStringArray(data['allowed-tools'] ?? data.allowedTools);
  const disableModelInvocation = toOptionalBoolean(data['disable-model-invocation'] ?? data.disableModelInvocation);
  const userInvocable = toOptionalBoolean(data['user-invocable'] ?? data.userInvocable);
  const context = toOptionalString(data.context);
  const agent = toOptionalString(data.agent);
  const model = toOptionalString(data.model);
  const argumentHint = toOptionalString(data['argument-hint'] ?? data.argumentHint);
  const whenToUse = toOptionalString(data.when_to_use ?? data.whenToUse);
  const version = toOptionalString(data.version);
  const category = toOptionalString(data.category);
  const tags = toStringArray(data.tags);
  const icon = toOptionalString(data.icon);
  const unknownFields = Object.keys(data).filter((key) => !KNOWN_FRONTMATTER_KEYS.has(key));

  if (!name) {
    diagnostics.push({
      severity: 'error',
      code: 'missing-required-field',
      field: 'name',
      message: 'Frontmatter is missing required field "name".',
    });
  } else if (name.length > 64 || !OFFICIAL_SKILL_NAME_RE.test(name)) {
    diagnostics.push({
      severity: 'warning',
      code: 'invalid-skill-name',
      field: 'name',
      message: `Skill name "${name}" does not follow lowercase kebab-case naming (a-z, 0-9, single hyphens, max 64 chars).`,
    });
  }

  if (!description) {
    diagnostics.push({
      severity: 'warning',
      code: 'missing-required-field',
      field: 'description',
      message: 'Frontmatter is missing recommended field "description".',
    });
  } else if (description.length > 1024) {
    diagnostics.push({
      severity: 'warning',
      code: 'invalid-description',
      field: 'description',
      message: `Skill description is ${description.length} characters (official recommendation: <= 1024).`,
    });
  }

  if (allowedTools.length > 0) {
    diagnostics.push({
      severity: 'info',
      code: 'allowed-tools-declaration',
      field: 'allowed-tools',
      message: `Skill declares allowed-tools (${allowedTools.join(', ')}). These are advisory only and never grant AP-Chat permissions.`,
    });
  }

  if (data.hooks !== undefined) {
    diagnostics.push({
      severity: 'info',
      code: 'vendor-extension-ignored',
      field: 'hooks',
      message: 'Skill declares vendor "hooks" metadata. AP-Chat preserves it for diagnostics and never executes it.',
    });
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(license ? { license } : {}),
    ...(compatibility ? { compatibility } : {}),
    ...(metadata ? { metadata } : {}),
    allowedTools,
    ...(disableModelInvocation !== undefined ? { disableModelInvocation } : {}),
    ...(userInvocable !== undefined ? { userInvocable } : {}),
    ...(context ? { context } : {}),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(data.arguments !== undefined ? { arguments: data.arguments } : {}),
    ...(data.hooks !== undefined ? { hooks: data.hooks } : {}),
    ...(whenToUse ? { whenToUse } : {}),
    ...(version ? { version } : {}),
    ...(category ? { category } : {}),
    tags,
    ...(icon ? { icon } : {}),
    unknownFields,
  };
}

export function parseSkillFrontmatter(raw: string): ParsedSkillDocument {
  const normalizedDoc = normalizeSkillDocument(raw);
  const split = splitFrontmatter(normalizedDoc);
  if (!split) {
    return {
      meta: {},
      body: normalizedDoc,
      data: {},
      normalized: emptyNormalized(),
      diagnostics: [],
    };
  }

  const diagnostics: SkillFrontmatterDiagnostic[] = [];
  let data: Record<string, unknown> = {};

  try {
    // Alias expansion is capped at conversion time (`doc.toJS`) — the parser
    // itself has no alias-budget option to set here.
    const doc = parseDocument(split.header, {
      schema: 'core',
      strict: false,
      uniqueKeys: false,
    });
    for (const err of doc.errors) {
      const pos = err.linePos?.[0];
      diagnostics.push({
        severity: 'error',
        code: 'yaml-syntax-error',
        message: err.message,
        ...(pos ? { line: split.headerStartLine + pos.line - 1, column: pos.col } : {}),
      });
    }
    for (const warn of doc.warnings) {
      const pos = warn.linePos?.[0];
      diagnostics.push({
        severity: 'warning',
        code: 'yaml-syntax-error',
        message: warn.message,
        ...(pos ? { line: split.headerStartLine + pos.line - 1, column: pos.col } : {}),
      });
    }
    const jsValue: unknown = doc.toJS({ maxAliasCount: 25 });
    if (jsValue && typeof jsValue === 'object' && !Array.isArray(jsValue)) {
      data = jsValue as Record<string, unknown>;
    } else if (jsValue !== null && jsValue !== undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-frontmatter-shape',
        line: split.headerStartLine,
        message: 'YAML frontmatter must be a mapping (key: value object).',
      });
    }
  } catch (err) {
    diagnostics.push({
      severity: 'error',
      code: 'yaml-syntax-error',
      line: split.headerStartLine,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const meta: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    const stringified = stringifyMetaValue(value);
    if (stringified !== undefined) meta[key] = stringified;
  }

  const normalized = normalizeParsedData(data, diagnostics);
  return { meta, body: split.body, data, normalized, diagnostics };
}

/** The skill body without its YAML frontmatter. */
export function stripSkillFrontmatter(raw: string): string {
  return parseSkillFrontmatter(raw).body.trim();
}
