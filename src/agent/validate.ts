/**
 * Tool validation: validate first, repair second.
 *
 * Invariant: an input that already satisfies its tool's schema is executed
 * completely unchanged (same object reference, zero repairs). Repairs run
 * only after strict validation fails, operate on a clone, are targeted at
 * the failing field, and must re-pass strict validation before execution.
 *
 * Repair order (deterministic): structural parse/unwrap -> key synonyms ->
 * A optional-null omission -> B stringified-JSON array parse -> C single
 * object wrap -> D bare-string wrap -> E degenerate markdown-link path ->
 * F enum normalization -> G scalar coercion -> H documented defaults.
 * B must precede D or '["a"]' would become ['["a"]'].
 */
import type { ToolDefinition } from '../types/tools';
import type { ToolCall } from '../types/messages';
import { parseAndRepairJson } from './json-repair';
import { uuidv7 } from '../lib/uuid';

export type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
  default?: unknown;
  format?: string;
  /** An explicitly nullable field accepts null; an optional field does not. */
  nullable?: boolean;
  additionalProperties?: boolean | JsonSchema;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
};

export type ErrorCategory = 'structural' | 'schema' | 'tool_name' | 'semantic' | 'policy';

export type ToolCallStatus = 'valid' | 'repaired' | 'rejected_unrecoverable' | 'rejected_unknown_tool' | 'rejected_policy';

export type IssueCategory =
  | 'invalid_json' | 'invalid_type' | 'missing_required' | 'unknown_field' | 'invalid_enum'
  | 'invalid_array_item' | 'invalid_path' | 'invalid_relational' | 'semantic' | 'permission_denied'
  | 'unsupported_capability' | 'tool_unavailable' | 'execution_timeout' | 'external_failure' | 'unknown_outcome';

export interface ModelReadableIssue {
  path: string[];
  code: string;
  category: IssueCategory;
  message: string;
}

const PATH_LIKE = /(^|_)(path|filepath|file|filename|file_name)$/i;
const PATH_FIELD_NAMES = new Set(['path', 'filepath', 'file_path', 'filename', 'file_name', 'file']);
export const REPAIR_CATALOGUE_VERSION = 'tool-repair/2';
export const REPAIR_RULE_ORDER = [
  'omit_optional_null', 'parse_stringified_array', 'parse_stringified_object', 'wrap_single_object', 'wrap_bare_string',
  'normalize_degenerate_path_link', 'normalize_enum', 'coerce_scalar', 'apply_default',
] as const;

export interface ValidationOutcome {
  ok: boolean;
  value: Record<string, unknown>;
  errors: string[];
  repairs?: string[];
  errorCategory?: ErrorCategory;
  issues?: ModelReadableIssue[];
  notes?: string[];
}

export interface ToolCallValidationResult {
  ok: boolean;
  status: ToolCallStatus;
  toolDefinition: ToolDefinition | null;
  canonicalCall: ToolCall;
  originalToolName: string;
  originalRawArguments: unknown;
  repairsApplied: string[];
  errors: string[];
  errorCategory?: ErrorCategory;
  schemaHint: string;
  issues?: ModelReadableIssue[];
  notes?: string[];
}

const KNOWN_TOOL_ALIASES: Record<string, string[]> = {
  run_code: ['runcode', 'run_code', 'execute_code', 'exec_code', 'run_python', 'python', 'python3', 'py', 'execute_python', 'run_js', 'run_javascript', 'javascript', 'eval_code', 'code_runner', 'run_script', 'code_execution'],
  run_shell: ['runshell', 'run_shell', 'shell', 'bash', 'terminal', 'cmd', 'command', 'execute_command', 'run_command', 'exec_shell', 'sh', 'zsh', 'cli'],
  install_package: ['installpackage', 'install_package', 'install_packages', 'pip', 'pip_install', 'install', 'package_install', 'add_package', 'npm_install', 'packages'],
  view_file: ['viewfile', 'view_file', 'read_lines', 'slice_file', 'head_file'],
  read_file: ['readfile', 'read_file', 'cat', 'get_file', 'open_file', 'load_file', 'fetch_file', 'read'],
  write_file: ['writefile', 'write_file', 'save_file', 'create_file', 'put_file', 'dump_file', 'write'],
  edit_file: ['editfile', 'edit_file', 'patch_file', 'replace_in_file', 'update_file', 'modify_file', 'str_replace'],
  list_files: ['listfiles', 'list_files', 'ls', 'dir', 'show_files', 'get_files', 'find_files', 'list'],
  reset_sandbox: ['resetsandbox', 'reset_sandbox', 'clear_sandbox', 'restart_sandbox', 'wipe_sandbox', 'reset'],
  update_plan: ['updateplan', 'update_plan', 'set_plan', 'plan_update', 'todo_write', 'todowrite', 'createplan', 'create_plan', 'make_plan', 'start_plan', 'write_plan'],
  ptc_run: ['ptcrun', 'ptc_run', 'run_ptc', 'ptc'],
  web_search: ['websearch', 'web_search', 'search', 'google_search', 'bing_search', 'duckduckgo_search', 'internet_search', 'online_search', 'search_web'],
  web_open: ['webopen', 'web_open', 'open_url', 'fetch_url', 'browse_url', 'get_url'],
  web_find: ['webfind', 'web_find', 'find_in_page', 'search_page'],
};

const ARGUMENT_SYNONYMS: Record<string, string[]> = {
  code: ['code', 'script', 'source', 'source_code', 'content', 'program', 'snippet', 'python_code', 'js_code', 'body'],
  language: ['language', 'lang', 'runtime', 'mode', 'programming_language'],
  command: ['command', 'cmd', 'shell_command', 'exec', 'script', 'bash', 'statement'],
  packages: ['packages', 'package', 'pkgs', 'pkg', 'names', 'dependencies', 'libraries', 'modules', 'requirements'],
  path: ['path', 'filepath', 'file_path', 'filename', 'file_name', 'file', 'target', 'dest', 'destination', 'location', 'name'],
  content: ['content', 'contents', 'text', 'data', 'body', 'file_content', 'filecontent', 'file_contents', 'filecontents', 'value', 'payload'],
  target: ['target', 'targetcontent', 'old_string', 'old_text', 'old', 'match'],
  replacement: ['replacement', 'replacementcontent', 'new_string', 'new_text', 'new'],
  mimeType: ['mimeType', 'mime_type', 'mimetype', 'contentType', 'content_type', 'media_type', 'type'],
  stdin: ['stdin', 'input', 'stdin_text', 'stdin_data', 'input_data'],
  query: ['query', 'q', 'search', 'search_query', 'prompt', 'term', 'terms', 'keyword', 'keywords', 'text', 'objective', 'question', 'search_terms'],
  offset: ['offset', 'start_line', 'startLine', 'from_line'],
  limit: ['limit', 'max_lines', 'maxLines', 'lines', 'count'],
  steps: ['steps', 'plan', 'tasks', 'items'],
  url: ['url', 'uri', 'link', 'href'],
};

const LANGUAGE_ENUM_MAP: Record<string, 'python' | 'javascript' | 'typescript'> = {
  python: 'python', python3: 'python', python2: 'python', py: 'python', pyodide: 'python', py3: 'python',
  javascript: 'javascript', js: 'javascript', node: 'javascript', nodejs: 'javascript', ecmascript: 'javascript',
  typescript: 'typescript', ts: 'typescript', tsx: 'typescript',
};

const ALIAS_TO_CANONICAL = new Map<string, string[]>();
for (const [canonical, aliases] of Object.entries(KNOWN_TOOL_ALIASES)) {
  for (const alias of aliases) {
    const list = ALIAS_TO_CANONICAL.get(alias) ?? [];
    if (!list.includes(canonical)) list.push(canonical);
    ALIAS_TO_CANONICAL.set(alias, list);
  }
}
const SYNONYM_SET_BY_KEY = new Map<string, ReadonlySet<string>>();
for (const [canonical, synonyms] of Object.entries(ARGUMENT_SYNONYMS)) {
  SYNONYM_SET_BY_KEY.set(canonical, new Set(synonyms.map((s) => s.toLowerCase())));
}

function cleanIdentifier(id: string): string {
  return id.trim().toLowerCase().replace(/^(functions|tools|tool)\./i, '').replace(/^tool_/i, '').replace(/[-_\s]+/g, '_');
}
const cleanedToolNameCache = new WeakMap<ToolDefinition, string>();
function cleanedToolName(def: ToolDefinition): string {
  let cached = cleanedToolNameCache.get(def);
  if (cached === undefined) { cached = cleanIdentifier(def.name); cleanedToolNameCache.set(def, cached); }
  return cached;
}

export function levenshtein(a: string, b: string): number {
  const an = a.length; const bn = b.length;
  if (an === 0) return bn; if (bn === 0) return an;
  let prev = new Int32Array(an + 1); let curr = new Int32Array(an + 1);
  for (let j = 0; j <= an; j++) prev[j] = j;
  for (let i = 1; i <= bn; i++) {
    curr[0] = i; const bi = b.charCodeAt(i - 1);
    for (let j = 1; j <= an; j++) {
      const cost = bi === a.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1; const ins = curr[j - 1] + 1; const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev; prev = curr; curr = tmp;
  }
  return prev[an];
}

function isConsequentialTool(def: ToolDefinition): boolean {
  // Mutations, process execution and anything that needs approval must be named
  // exactly. A read-only network tool keeps fuzzy resolution: a near-miss there
  // cannot write, and refusing it only spends a model turn.
  return def.requiresApproval === true || def.sideEffect === 'filesystem' || def.sideEffect === 'process';
}

/** Resolve a tool name. Exact/clean/alias first; fuzzy only when unique. */
export function resolveToolName(candidateName: string, availableTools: ToolDefinition[]): { resolvedDef: ToolDefinition | null; repairs: string[]; error?: string } {
  const repairs: string[] = []; const raw = candidateName.trim();
  const exact = availableTools.filter((t) => t.name === raw);
  if (exact.length === 1) return { resolvedDef: exact[0]!, repairs };
  if (exact.length > 1) return { resolvedDef: null, repairs, error: `Ambiguous tool name "${raw}": it matches multiple registered tools. Use the exact tool name.` };
  const cleaned = cleanIdentifier(raw);
  const cleanMatches = availableTools.filter((t) => cleanedToolName(t) === cleaned);
  if (cleanMatches.length === 1) { repairs.push(`resolved_tool_name_casing:"${raw}"->"${cleanMatches[0]!.name}"`); return { resolvedDef: cleanMatches[0]!, repairs }; }
  if (cleanMatches.length > 1) return { resolvedDef: null, repairs, error: `Ambiguous tool name "${raw}": could be ${cleanMatches.map((t) => `"${t.name}"`).join(' or ')}. Use the exact tool name.` };
  const rawLower = raw.toLowerCase();
  const aliasSets = [ALIAS_TO_CANONICAL.get(cleaned), rawLower !== cleaned ? ALIAS_TO_CANONICAL.get(rawLower) : undefined].filter(Boolean) as string[][];
  const aliasMatches: ToolDefinition[] = [];
  for (const set of aliasSets) for (const canonical of set!) { const m = availableTools.find((t) => t.name === canonical); if (m && !aliasMatches.includes(m)) aliasMatches.push(m); }
  if (aliasMatches.length === 1) { repairs.push(`resolved_tool_alias:"${raw}"->"${aliasMatches[0]!.name}"`); return { resolvedDef: aliasMatches[0]!, repairs }; }
  if (aliasMatches.length > 1) return { resolvedDef: null, repairs, error: `Ambiguous tool name "${raw}": could be ${aliasMatches.map((t) => `"${t.name}"`).join(' or ')}. Use the exact tool name.` };
  let bestDist = Infinity; let best: ToolDefinition[] = [];
  for (const tool of availableTools) {
    const maxAllowed = tool.name.length >= 7 ? 2 : 1;
    if (Math.abs(cleaned.length - tool.name.length) > maxAllowed) continue;
    const dist = levenshtein(cleaned, cleanedToolName(tool));
    if (dist <= maxAllowed && dist < bestDist) { bestDist = dist; best = [tool]; }
    else if (dist === bestDist && dist <= maxAllowed) best.push(tool);
  }
  if (best.length === 1) {
    // A near-miss name is not an authorization. Guessing on a tool that writes,
    // runs a process or needs approval can execute a consequential operation
    // the model never named, so the model must emit the exact name.
    if (isConsequentialTool(best[0]!)) {
      return { resolvedDef: null, repairs, error: `Unknown tool "${raw}". It is close to "${best[0]!.name}", which can change state, so a near-match is not accepted. Use the exact name "${best[0]!.name}" if that is what you meant.` };
    }
    repairs.push(`resolved_tool_fuzzy:"${raw}"->"${best[0]!.name}"(distance=${bestDist})`); return { resolvedDef: best[0]!, repairs };
  }
  if (best.length > 1) return { resolvedDef: null, repairs, error: `Ambiguous tool name "${raw}": could be ${best.map((t) => `"${t.name}"`).join(' or ')}. Use the exact tool name.` };
  const availableList = availableTools.map((t) => `"${t.name}"`).join(', ');
  return { resolvedDef: null, repairs, error: `Unknown tool "${raw}". Available tools: ${availableList || '(none)'}` };
}

const WRAPPER_KEY_SET = new Set(['arguments', 'parameters', 'params', 'args', 'input', 'tool_input', 'action_input', 'call', 'function']);

export function unwrapArgumentContainers(raw: unknown): { unwrapped: Record<string, unknown>; repairs: string[] } {
  const repairs: string[] = [];
  let current: unknown = raw;
  if (typeof current === 'string') {
    const jsonResult = parseAndRepairJson(current);
    if (jsonResult.repairs.length > 0) repairs.push(...jsonResult.repairs.map((r) => `json:${r}`));
    current = jsonResult.parsed;
  }
  if (Array.isArray(current) && current.length === 1 && typeof current[0] === 'object' && current[0] !== null) {
    current = current[0]; repairs.push('unwrapped_single_element_array');
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) return { unwrapped: {}, repairs };
  let obj = { ...(current as Record<string, unknown>) };
  for (let depth = 0; depth < 3; depth++) {
    const keys = Object.keys(obj);
    const parseInner = (inner: unknown): unknown => {
      if (typeof inner === 'string') { const res = parseAndRepairJson(inner); if (res.repairs.length > 0) repairs.push(...res.repairs.map((r) => `json:${r}`)); return res.parsed; }
      return inner;
    };
    if (keys.length === 1 && WRAPPER_KEY_SET.has(keys[0]!.toLowerCase())) {
      const parsedInner = parseInner(obj[keys[0]!]);
      if (parsedInner && typeof parsedInner === 'object' && !Array.isArray(parsedInner)) { obj = { ...(parsedInner as Record<string, unknown>) }; repairs.push(`unwrapped_wrapper:${keys[0]}`); continue; }
    }
    const hasWrapper = keys.find((k) => WRAPPER_KEY_SET.has(k.toLowerCase()));
    if (hasWrapper && (keys.includes('tool') || keys.includes('name') || keys.length <= 3)) {
      const parsedInner = parseInner(obj[hasWrapper]);
      if (parsedInner && typeof parsedInner === 'object' && !Array.isArray(parsedInner)) { obj = { ...(parsedInner as Record<string, unknown>) }; repairs.push(`unwrapped_nested_wrapper:${hasWrapper}`); continue; }
    }
    break;
  }
  return { unwrapped: obj, repairs };
}

interface SchemaMetadata { props: Record<string, JsonSchema>; propEntries: Array<[string, JsonSchema]>; schemaKeySet: ReadonlySet<string>; cleanedSchemaKeys: Array<{ key: string; cleaned: string; synonyms: ReadonlySet<string> | undefined }>; required: string[]; }
const schemaMetadataCache = new WeakMap<JsonSchema, SchemaMetadata>();
function getSchemaMetadata(schema: JsonSchema): SchemaMetadata {
  let cached = schemaMetadataCache.get(schema); if (cached) return cached;
  const props = schema.properties ?? {}; const propEntries = Object.entries(props); const schemaKeySet = new Set<string>();
  const cleanedSchemaKeys: SchemaMetadata['cleanedSchemaKeys'] = [];
  for (const [key] of propEntries) { schemaKeySet.add(key); cleanedSchemaKeys.push({ key, cleaned: cleanIdentifier(key), synonyms: SYNONYM_SET_BY_KEY.get(key) }); }
  cached = { props, propEntries, schemaKeySet, cleanedSchemaKeys, required: Array.isArray(schema.required) ? schema.required : [] };
  schemaMetadataCache.set(schema, cached); return cached;
}

export function normalizeArgumentKeys(rawArgs: Record<string, unknown>, schema: JsonSchema): { normalized: Record<string, unknown>; repairs: string[]; conflicts: string[] } {
  const meta = getSchemaMetadata(schema); const rawKeys = Object.keys(rawArgs);
  let hasUnknownKey = false;
  for (let i = 0; i < rawKeys.length; i++) if (!meta.schemaKeySet.has(rawKeys[i])) { hasUnknownKey = true; break; }
  if (!hasUnknownKey) return { normalized: { ...rawArgs }, repairs: [], conflicts: [] };
  const normalized: Record<string, unknown> = { ...rawArgs }; const repairs: string[] = []; const conflicts: string[] = [];
  for (const { key: schemaKey, cleaned: cleanedSchemaKey, synonyms } of meta.cleanedSchemaKeys) {
    const hasCanonical = schemaKey in normalized && normalized[schemaKey] !== undefined && normalized[schemaKey] !== null;
    for (const rawKey of Object.keys(normalized)) {
      if (rawKey === schemaKey) continue;
      if (meta.schemaKeySet.has(rawKey)) continue;
      const cleanedRawKey = cleanIdentifier(rawKey);
      const isMatch = cleanedRawKey === cleanedSchemaKey || (synonyms ? (synonyms.has(rawKey.toLowerCase()) || synonyms.has(cleanedRawKey)) : false);
      if (!isMatch) continue;
      if (hasCanonical) {
        // Two names for one slot with different values is an ambiguous intent.
        // Guessing which one the model meant is how the wrong target executes.
        if (!sameArgumentValue(normalized[schemaKey], normalized[rawKey])) {
          conflicts.push(`Conflicting values for "${schemaKey}": "${rawKey}"=${summarizeArgument(normalized[rawKey])} but "${schemaKey}"=${summarizeArgument(normalized[schemaKey])}. Send one value under one name.`);
          break;
        }
        delete normalized[rawKey];
        repairs.push(`mapped_argument_key:"${rawKey}"->"${schemaKey}"(duplicate alias dropped)`);
      } else {
        normalized[schemaKey] = normalized[rawKey]; delete normalized[rawKey]; repairs.push(`mapped_argument_key:"${rawKey}"->"${schemaKey}"`);
      }
      break;
    }
  }
  return { normalized, repairs, conflicts };
}

function sameArgumentValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Short, value-free description of an argument for an ambiguity message. */
function summarizeArgument(value: unknown): string {
  if (typeof value === 'string') return value.length > 60 ? `a ${value.length}-character string` : JSON.stringify(value);
  if (Array.isArray(value)) return `an array of ${value.length} item${value.length === 1 ? '' : 's'}`;
  if (value === null) return 'null';
  if (typeof value === 'object') return 'an object';
  return String(value);
}

const SENSITIVE_STRING_ARGS = new Set(['id', 'account', 'accountid', 'recipient', 'to', 'amount', 'currency', 'url', 'uri', 'path', 'command', 'cmd', 'target', 'repo', 'owner', 'branch', 'token', 'secret', 'expected_revision']);
/**
 * Fields whose value is the user's payload, not a shape to be repaired.
 * Serializing an object into `content`, `code` or `command`, or unwrapping one
 * of these out of a one-element array, changes the operation itself.
 */
const CONTENT_BEARING_ARGS = new Set(['content', 'code', 'command', 'cmd', 'script', 'sql', 'prompt', 'body', 'target', 'replacement', 'old_string', 'new_string', 'path', 'url', 'uri']);

/** A strict decimal literal, the only string form a number field may accept. */
const NUMERIC_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Parse a numeric string exactly, or reject it.
 *
 * `Number()` accepts `0x10`, `Infinity`, `1e999` and blank strings. A number
 * field that silently gains one of those has been guessed at, not repaired.
 * Integers must be mathematically integral and inside the safe range: `1.5`
 * and `"2abc"` are refused rather than truncated.
 */
export function parseStrictNumber(value: string, integerOnly: boolean): number | null {
  const text = value.trim();
  if (!NUMERIC_LITERAL.test(text)) return null;
  const num = Number(text);
  if (!Number.isFinite(num)) return null;
  if (integerOnly && (!Number.isInteger(num) || !Number.isSafeInteger(num))) return null;
  return num;
}

/** Scalar coercion with narrow, documented preconditions. No comma-splitting. */
export function coerceScalar(value: unknown, propSchema: JsonSchema, argName?: string): { value: unknown; repairs: string[] } {
  const repairs: string[] = [];
  if (value === undefined || value === null) return { value, repairs };
  const expectedType = propSchema.type;
  const name = argName?.toLowerCase() ?? '';
  const contentBearing = CONTENT_BEARING_ARGS.has(name);
  if (typeof value === 'string' && expectedType !== 'string' && !contentBearing) {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      const res = parseAndRepairJson(trimmed);
      if (res.success && res.parsed !== null) { value = res.parsed; repairs.push('parsed_stringified_json_property'); }
    }
  }
  switch (expectedType) {
    case 'number': case 'integer': {
      if (typeof value === 'string') {
        const num = parseStrictNumber(value, expectedType === 'integer');
        if (num !== null) { repairs.push(`coerced_string_to_${expectedType}:${num}`); return { value: num, repairs }; }
      }
      // A number that is not integral cannot become an integer by truncation.
      break;
    }
    case 'boolean': {
      // Only the four literal spellings; a number is never read as a truthiness
      // value, but "1"/"0" are unambiguous in a boolean field.
      if (typeof value === 'string') { const lower = value.trim().toLowerCase(); if (['true', 'yes', 't', 'y', '1'].includes(lower)) { repairs.push('coerced_string_to_boolean:true'); return { value: true, repairs }; } if (['false', 'no', 'f', 'n', '0'].includes(lower)) { repairs.push('coerced_string_to_boolean:false'); return { value: false, repairs }; } }
      break;
    }
    case 'array': {
      // Only a bare string for a string-item array; an object or a number is
      // never wrapped on a guess (the ordered catalogue's D rule also does this).
      if (!Array.isArray(value) && typeof value === 'string' && propSchema.items?.type === 'string') {
        repairs.push('wrapped_bare_string_in_array');
        return { value: [value], repairs };
      }
      if (Array.isArray(value) && propSchema.items?.type === 'string' && value.every((item) => typeof item === 'string')) {
        return { value, repairs };
      }
      break;
    }
    case 'string': {
      if (contentBearing) break;
      if ((typeof value === 'number' || typeof value === 'boolean') && !SENSITIVE_STRING_ARGS.has(name)) { repairs.push(`coerced_${typeof value}_to_string`); return { value: String(value), repairs }; }
      if (!SENSITIVE_STRING_ARGS.has(name) && typeof value === 'object') { try { const s = JSON.stringify(value, null, 2); if (s !== undefined) { repairs.push('serialized_object_to_string'); return { value: s, repairs }; } } catch { /* reject later */ } }
      break;
    }
    case 'object': {
      if (Array.isArray(value) && propSchema.properties && 'allow' in propSchema.properties) { const allow = value.map((item) => String(item).trim()).filter(Boolean); repairs.push(`wrapped_array_into_allow_object:${argName ?? 'object'}`); return { value: { allow }, repairs }; }
      break;
    }
    default: break;
  }
  if (propSchema.enum && Array.isArray(propSchema.enum) && typeof value === 'string') {
    const rawVal = value.trim(); const allowed = propSchema.enum as string[];
    if (allowed.includes(rawVal)) return { value: rawVal, repairs };
    const ci = allowed.find((e) => typeof e === 'string' && e.toLowerCase() === rawVal.toLowerCase());
    if (ci) { repairs.push(`normalized_enum_case:"${rawVal}"->"${ci}"`); return { value: ci, repairs }; }
    const lang = LANGUAGE_ENUM_MAP[rawVal.toLowerCase()];
    if (lang && allowed.includes(lang)) { repairs.push(`normalized_enum_alias:"${rawVal}"->"${lang}"`); return { value: lang, repairs }; }
  }
  return { value, repairs };
}

function typeOf(v: unknown): string { if (Array.isArray(v)) return 'array'; if (v === null) return 'null'; return typeof v; }
function typeMatches(v: unknown, expected: string | undefined): boolean {
  if (!expected) return true;
  const actual = typeOf(v);
  if (expected === 'integer') return actual === 'number' && Number.isInteger(v);
  if (expected === 'object') return actual === 'object' && !Array.isArray(v);
  return actual === expected;
}
function allowsEmpty(defName: string, key: string): boolean {
  return (defName === 'edit_file' && key === 'replacement') || (defName === 'write_file' && key === 'content');
}
function withArticle(word: string): string {
  return /^[aeiou]/i.test(word) ? `an ${word}` : `a ${word}`;
}
function describeValue(v: unknown): string {
  if (v === null) return 'null'; if (Array.isArray(v)) return 'an array';
  if (typeof v === 'object') return 'an object'; return withArticle(typeof v);
}

/** Strict validation only — never modifies input. Unknown extra fields are allowed (back-compat). */
export function strictIssues(def: ToolDefinition, args: unknown): ModelReadableIssue[] {
  const issues: ModelReadableIssue[] = [];
  const schema = (def.parameters ?? {}) as JsonSchema;
  const meta = getSchemaMetadata(schema);
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return [{ path: [], code: 'invalid_type', category: 'invalid_type', message: `Tool arguments for "${def.name}" must be an object. Received ${describeValue(args)}.` }];
  }
  const obj = args as Record<string, unknown>;
  for (const key of meta.required) {
    const v = obj[key];
    const nullable = meta.props[key]?.nullable === true;
    const missing = v === undefined || (v === null && !nullable) || (typeof v === 'string' && !allowsEmpty(def.name, key) && v.trim() === '') || (Array.isArray(v) && v.length === 0);
    if (missing) {
      const cat: IssueCategory = (v === null && !meta.required.includes(key)) ? 'invalid_type' : 'missing_required';
      const typeHint = meta.props[key]?.type ? withArticle(meta.props[key]!.type!) : 'provided';
      const detail = meta.props[key]?.description ?? 'Provide a valid value.';
      issues.push({ path: [key], code: cat === 'missing_required' ? 'missing_required' : 'invalid_type', category: cat, message: `missing required argument "${key}". The "${key}" argument must be ${typeHint}. ${detail}` });
    }
  }
  for (const [key, prop] of meta.propEntries) {
    if (!(key in obj)) continue;
    const v = obj[key];
    if (v === undefined) { if (!meta.required.includes(key)) continue; continue; }
    if (v === null) {
      if (prop.nullable === true) continue;
      if (!meta.required.includes(key)) issues.push({ path: [key], code: 'invalid_type', category: 'invalid_type', message: `The "${key}" argument must be ${prop.type ? withArticle(prop.type) : 'valid'}. Received null. Omit "${key}" instead of passing null.` });
      continue;
    }
    if (!typeMatches(v, prop.type)) {
      const cat: IssueCategory = PATH_LIKE.test(key) || PATH_FIELD_NAMES.has(key.toLowerCase()) ? 'invalid_path' : 'invalid_type';
      const expectTxt = prop.type === 'array' && prop.items?.type ? `an array of ${prop.items.type}s` : (prop.type ? withArticle(prop.type) : 'a valid value');
      const shortExpect = prop.type ? withArticle(prop.type) : 'a valid value';
      issues.push({ path: [key], code: 'invalid_type', category: cat, message: `The "${key}" argument must be ${expectTxt}. Received ${describeValue(v)}. "${key}" must be ${shortExpect}.` });
      continue;
    }
    if (prop.enum && !prop.enum.includes(v)) {
      issues.push({ path: [key], code: 'invalid_enum', category: 'invalid_enum', message: `The "${key}" argument must be one of ${prop.enum.map((e) => `"${String(e)}"`).join(', ')}. Received ${JSON.stringify(v)}.` });
      continue;
    }
    if (prop.type === 'array' && prop.items?.type && Array.isArray(v)) {
      const bad = v.findIndex((item) => !typeMatches(item, prop.items?.type));
      if (bad !== -1) issues.push({ path: [key, String(bad)], code: 'invalid_array_item', category: 'invalid_array_item', message: `The "${key}[${bad}]" argument must be a ${prop.items.type}. Received ${describeValue(v[bad])}.` });
    }
    if (prop.type === 'object' && prop.properties && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const rk of prop.required ?? []) {
        const rv = (v as Record<string, unknown>)[rk];
        const rNullable = prop.properties[rk]?.nullable === true;
        if (rv === undefined || (rv === null && !rNullable)) issues.push({ path: [key, rk], code: 'missing_required', category: 'missing_required', message: `missing required argument "${key}.${rk}".` });
      }
    }
    const constraint = constraintIssue(key, prop, v);
    if (constraint) issues.push(constraint);
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(obj)) {
      if (!meta.schemaKeySet.has(key) && obj[key] !== undefined) {
        issues.push({ path: [key], code: 'unknown_field', category: 'unknown_field', message: `Argument "${key}" is not accepted by "${def.name}". Allowed arguments: ${[...meta.schemaKeySet].join(', ')}. Remove "${key}".` });
      }
    }
  }
  return issues;
}

/** Declared numeric, string, enum and array limits are real checks, not prose. */
function constraintIssue(key: string, prop: JsonSchema, v: unknown): ModelReadableIssue | null {
  if (prop.enum && !prop.enum.includes(v)) {
    return { path: [key], code: 'invalid_enum', category: 'invalid_enum', message: `The "${key}" argument must be one of ${prop.enum.map((e) => `"${String(e)}"`).join(', ')}. Received ${JSON.stringify(v)}.` };
  }
  if (typeof v === 'string') {
    if (typeof prop.minLength === 'number' && v.length < prop.minLength) {
      return { path: [key], code: 'too_short', category: 'semantic', message: `The "${key}" argument must be at least ${prop.minLength} characters; received ${v.length}.` };
    }
    if (typeof prop.maxLength === 'number' && v.length > prop.maxLength) {
      return { path: [key], code: 'too_long', category: 'semantic', message: `The "${key}" argument must be at most ${prop.maxLength} characters; received ${v.length}. Split the work into smaller calls.` };
    }
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (typeof prop.minimum === 'number' && v < prop.minimum) {
      return { path: [key], code: 'below_minimum', category: 'semantic', message: `The "${key}" argument must be at least ${prop.minimum}; received ${v}.` };
    }
    if (typeof prop.maximum === 'number' && v > prop.maximum) {
      return { path: [key], code: 'above_maximum', category: 'semantic', message: `The "${key}" argument must be at most ${prop.maximum}; received ${v}.` };
    }
  }
  if (Array.isArray(v)) {
    if (typeof prop.minItems === 'number' && v.length < prop.minItems) {
      return { path: [key], code: 'too_few_items', category: 'semantic', message: `The "${key}" argument must have at least ${prop.minItems} item${prop.minItems === 1 ? '' : 's'}; received ${v.length}.` };
    }
    if (typeof prop.maxItems === 'number' && v.length > prop.maxItems) {
      return { path: [key], code: 'too_many_items', category: 'semantic', message: `The "${key}" argument must have at most ${prop.maxItems} items; received ${v.length}.` };
    }
  }
  return null;
}

function valueMatchesSchema(value: unknown, schema: JsonSchema): boolean {
  if (!typeMatches(value, schema.type)) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const rk of schema.required ?? []) if (obj[rk] === undefined || obj[rk] === null) return false;
    for (const [k, sub] of Object.entries(schema.properties ?? {})) if (k in obj && obj[k] !== undefined && obj[k] !== null && !valueMatchesSchema(obj[k], sub)) return false;
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items) return value.every((i) => valueMatchesSchema(i, schema.items!));
  return true;
}

function degeneratePathLink(value: string): string | null {
  const m = value.trim().match(/^\[([^\]]+)\]\(([^)]*)\)$/);
  if (!m) return null;
  const text = m[1]!.trim(); const url = m[2]!.trim();
  const squash = (s: string) => s.replace(/\s+/g, '');
  if (squash(text) === squash(url) && squash(text).length > 0 && !/\s{2,}/.test(value.replace(/^\[[^\]]+\]\([^)]*\)$/, ''))) return squash(url);
  return null;
}

/** Every rule `applyRepairs` can report. Kept as a list so policy can name one. */
export const REPAIR_RULES = [
  'omit_optional_null',
  'parse_stringified_array',
  'parse_stringified_object',
  'wrap_single_object',
  'wrap_bare_string',
  'normalize_degenerate_path_link',
  'normalize_enum',
  'coerce_scalar',
  'apply_default',
] as const;
export type RepairRule = (typeof REPAIR_RULES)[number];

/**
 * Shape repairs rebuild the packaging of an argument. `coerce_scalar` changes
 * the kind of value the model sent, so it is the one a write must never get.
 */
const COERCION_RULES: readonly RepairRule[] = ['coerce_scalar'];
const REPAIR_RULE_SET = new Set<string>(REPAIR_RULES);

export interface RepairRulePolicy {
  /** Rules that are off for every call. */
  disabled: readonly RepairRule[];
  /** Rules off only for a provider, keyed by canonical provider id. */
  byProvider: Readonly<Record<string, readonly RepairRule[]>>;
  /** Value coercions a consequential tool (write/process/approval) may not use. */
  blockedForConsequential: readonly RepairRule[];
}

const DEFAULT_REPAIR_POLICY: RepairRulePolicy = {
  disabled: [],
  byProvider: {},
  blockedForConsequential: COERCION_RULES,
};

let repairPolicy: RepairRulePolicy = DEFAULT_REPAIR_POLICY;

/** Replace part of the repair policy. Server boot and tests call this. */
export function configureRepairRules(patch: Partial<RepairRulePolicy>): void {
  const clean = (rules: readonly string[] | undefined): RepairRule[] =>
    (rules ?? []).filter((rule): rule is RepairRule => REPAIR_RULE_SET.has(rule));
  repairPolicy = {
    disabled: patch.disabled ? clean(patch.disabled) : repairPolicy.disabled,
    byProvider: patch.byProvider
      ? Object.fromEntries(Object.entries(patch.byProvider).map(([provider, rules]) => [provider, clean(rules)]))
      : repairPolicy.byProvider,
    blockedForConsequential: patch.blockedForConsequential
      ? clean(patch.blockedForConsequential)
      : repairPolicy.blockedForConsequential,
  };
}

export function resetRepairRules(): void {
  repairPolicy = DEFAULT_REPAIR_POLICY;
}

export function repairRulePolicy(): Readonly<RepairRulePolicy> {
  return repairPolicy;
}

/**
 * Server boot config: `AP_TOOL_REPAIR_DISABLED=rule,rule`,
 * `AP_TOOL_REPAIR_PROVIDER_DISABLED=provider=rule,rules;provider2=rule` and
 * `AP_TOOL_REPAIR_WRITES_ALLOW_COERCION=1` to stop blocking value coercion on
 * consequential tools (not recommended). Unknown rule names are ignored.
 */
export function configureRepairRulesFromEnv(env: Record<string, string | undefined> = process.env): void {
  const list = (value: string | undefined) => (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);
  const byProvider: Record<string, RepairRule[]> = {};
  for (const entry of (env.AP_TOOL_REPAIR_PROVIDER_DISABLED ?? '').split(';')) {
    const [provider, rules] = entry.split('=');
    if (!provider?.trim() || !rules) continue;
    byProvider[provider.trim()] = list(rules) as RepairRule[];
  }
  configureRepairRules({
    ...(env.AP_TOOL_REPAIR_DISABLED !== undefined ? { disabled: list(env.AP_TOOL_REPAIR_DISABLED) as RepairRule[] } : {}),
    ...(Object.keys(byProvider).length > 0 ? { byProvider } : {}),
    ...(env.AP_TOOL_REPAIR_WRITES_ALLOW_COERCION === '1' ? { blockedForConsequential: [] } : {}),
  });
}

/** Whether a rule may run for this call. Unknown rules are refused. */
export function repairRuleAllowed(rule: string, options: { provider?: string | null; consequential?: boolean } = {}): boolean {
  if (!REPAIR_RULE_SET.has(rule)) return false;
  if (repairPolicy.disabled.includes(rule as RepairRule)) return false;
  const provider = options.provider?.trim();
  if (provider && repairPolicy.byProvider[provider]?.includes(rule as RepairRule)) return false;
  if (options.consequential && repairPolicy.blockedForConsequential.includes(rule as RepairRule)) return false;
  return true;
}

function parseStringifiedContainer(raw: string, expected: 'array' | 'object'): unknown | undefined {
  const trimmed = raw.trim();
  const isFenced = trimmed.startsWith('```') && trimmed.endsWith('```');
  const openChar = expected === 'array' ? '[' : '{';
  if (!trimmed.startsWith(openChar) && !isFenced) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (expected === 'array' && Array.isArray(parsed)) return parsed;
    if (expected === 'object' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to resilient repair for minor syntax defects or code fences.
  }
  const repaired = parseAndRepairJson(trimmed);
  if (!repaired.success) return undefined;
  if (expected === 'array' && Array.isArray(repaired.parsed)) return repaired.parsed;
  if (expected === 'object' && repaired.parsed && typeof repaired.parsed === 'object' && !Array.isArray(repaired.parsed)) {
    return repaired.parsed;
  }
  return undefined;
}

/** Ordered, schema-targeted repairs on a clone. Returns repairs + notes. */
function applyRepairs(def: ToolDefinition, work: Record<string, unknown>, context?: RepairContext | null): { repairs: string[]; notes: string[] } {
  const repairs: string[] = []; const notes: string[] = [];
  const schema = (def.parameters ?? {}) as JsonSchema; const meta = getSchemaMetadata(schema);
  const consequential = isConsequentialTool(def);
  const allow = (rule: RepairRule) => repairRuleAllowed(rule, { provider: context?.provider, consequential });
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    // A optional null
    if (allow('omit_optional_null')) for (const [key] of meta.propEntries) {
      if (!(key in work)) continue;
      if (work[key] === null && !meta.required.includes(key) && meta.props[key]?.nullable !== true) { delete work[key]; repairs.push(`omit_optional_null:${key}`); changed = true; }
    }
    // B stringified array (strict JSON first, then fenced/repairable JSON array)
    if (allow('parse_stringified_array')) for (const [key, prop] of meta.propEntries) {
      const v = work[key];
      if (prop.type === 'array' && typeof v === 'string' && !CONTENT_BEARING_ARGS.has(key.toLowerCase())) {
        const parsed = parseStringifiedContainer(v, 'array');
        if (parsed !== undefined) { work[key] = parsed; repairs.push(`parse_stringified_array:${key}`); changed = true; }
      }
    }
    // B2 stringified object (shape unpack, distinct from scalar coercion)
    if (allow('parse_stringified_object')) for (const [key, prop] of meta.propEntries) {
      const v = work[key];
      if (prop.type === 'object' && typeof v === 'string' && !CONTENT_BEARING_ARGS.has(key.toLowerCase())) {
        const parsed = parseStringifiedContainer(v, 'object');
        if (parsed !== undefined) { work[key] = parsed; repairs.push(`parse_stringified_object:${key}`); changed = true; }
      }
    }
    // C single object wrap
    if (allow('wrap_single_object')) for (const [key, prop] of meta.propEntries) {
      const v = work[key];
      if (prop.type === 'array' && v && typeof v === 'object' && !Array.isArray(v) && prop.items && valueMatchesSchema(v, prop.items)) { work[key] = [v]; repairs.push(`wrap_single_object:${key}`); changed = true; }
    }
    // D bare string wrap (string-item arrays only; no comma split)
    if (allow('wrap_bare_string')) for (const [key, prop] of meta.propEntries) {
      const v = work[key];
      if (prop.type === 'array' && typeof v === 'string' && prop.items?.type === 'string') { work[key] = [v]; repairs.push(`wrap_bare_string:${key}`); changed = true; }
    }
    // E degenerate markdown link on path-like fields only
    if (allow('normalize_degenerate_path_link')) for (const [key, prop] of meta.propEntries) {
      const v = work[key];
      if (typeof v === 'string' && (PATH_FIELD_NAMES.has(key.toLowerCase()) || PATH_LIKE.test(key)) && prop.type === 'string') {
        const fixed = degeneratePathLink(v);
        if (fixed && fixed !== v) { work[key] = fixed; repairs.push(`normalize_degenerate_path_link:${key}`); changed = true; }
      }
    }
    // F+G enum/scalar coercion via legacy helper (failure already established)
    const allowEnum = allow('normalize_enum');
    const allowCoerce = allow('coerce_scalar');
    if (allowEnum || allowCoerce) for (const [key, prop] of meta.propEntries) {
      if (!(key in work)) continue;
      const before = work[key];
      if (before === undefined || before === null) continue;
      const { value, repairs: r } = coerceScalar(before, prop, key);
      // Skip array coercions already handled above (B/C/D supersede generic wrap)
      const filtered = r.filter((x) => !(prop.type === 'array' && (x.startsWith('wrapped_') || x.startsWith('split_comma'))))
        .filter((x) => (x.startsWith('normalized_enum') ? allowEnum : allowCoerce));
      if (filtered.length && value !== before) { work[key] = value; repairs.push(...filtered.map((x) => x.startsWith('normalized_enum') ? `normalize_enum:${key}` : `coerce_scalar:${key}:${x}`)); changed = true; }
    }
    // H defaults
    if (allow('apply_default')) {
      for (const [key, prop] of meta.propEntries) {
        if (!(key in work) || work[key] === undefined) {
          if (prop.default !== undefined && !meta.required.includes(key)) { work[key] = prop.default; repairs.push(`apply_default:${key}`); notes.push(`Default applied: "${key}"=${JSON.stringify(prop.default)}.`); changed = true; }
        }
      }
      if (def.name === 'run_code' && (work.language === undefined || work.language === null || (typeof work.language === 'string' && work.language.trim() === ''))) {
        if ('code' in work && work.code !== undefined && work.code !== null) { work.language = 'python'; repairs.push('apply_default:language'); notes.push('Default applied: "language"="python".'); changed = true; }
      }
    }
    if (!changed) break;
  }
  return { repairs, notes };
}

export function validateToolArguments(def: ToolDefinition, rawArgs: unknown, context?: RepairContext | null): ValidationOutcome {
  // Fast path: plain object that strictly validates -> unchanged reference.
  // Exception: a degenerate markdown link on a path-like field is a valid
  // string but never a valid path intent, so that one narrow case is cloned
  // and repaired even though the type check passed.
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    const issues0 = strictIssues(def, rawArgs);
    // Aliased keys for schema fields must be mapped even when the call is
    // otherwise valid, or executors that read canonical keys miss the value.
    if (issues0.length === 0) {
      const schemaA = (def.parameters ?? {}) as JsonSchema;
      const metaA = getSchemaMetadata(schemaA);
      const objA = rawArgs as Record<string, unknown>;
      const hasUnknown = Object.keys(objA).some((k) => !metaA.schemaKeySet.has(k));
      let aliasMaps = false;
      if (hasUnknown) {
        const probe = normalizeArgumentKeys(objA, schemaA);
        aliasMaps = probe.repairs.length > 0 || probe.conflicts.length > 0;
      }
      if (aliasMaps) {
        // fall through to clone+repair below
      } else {
      const schema0 = (def.parameters ?? {}) as JsonSchema;
      const meta0 = getSchemaMetadata(schema0);
      const obj0 = rawArgs as Record<string, unknown>;
      let linkRepair: Record<string, unknown> | null = null;
      for (const [key, prop] of meta0.propEntries) {
        const v = obj0[key];
        if (typeof v === 'string' && prop.type === 'string' && (PATH_FIELD_NAMES.has(key.toLowerCase()) || PATH_LIKE.test(key))) {
          const fixed = degeneratePathLink(v);
          if (fixed && fixed !== v) { linkRepair ??= { ...obj0 }; linkRepair[key] = fixed; }
        }
      }
      if (linkRepair && repairRuleAllowed('normalize_degenerate_path_link', { provider: context?.provider, consequential: isConsequentialTool(def) })) return { ok: true, value: linkRepair, errors: [], repairs: Object.keys(linkRepair).filter((k) => linkRepair![k] !== obj0[k]).map((k) => `normalize_degenerate_path_link:${k}`), issues: [], notes: [] };
      return { ok: true, value: rawArgs as Record<string, unknown>, errors: [], repairs: [], issues: [], notes: [] };
      }
    }
  }
  // String raw: try strict JSON first (no repair), then structural repair.
  const allRepairs: string[] = []; const notes: string[] = [];
  let candidate: Record<string, unknown>;
  if (typeof rawArgs === 'string') {
    let strictlyParsed: unknown = null; let strictOk = false;
    try { strictlyParsed = JSON.parse(rawArgs.trim()); strictOk = true; } catch { /* repair below */ }
    if (strictOk && strictlyParsed && typeof strictlyParsed === 'object' && !Array.isArray(strictlyParsed) && strictIssues(def, strictlyParsed).length === 0) {
      return { ok: true, value: strictlyParsed as Record<string, unknown>, errors: [], repairs: ['parsed_json_arguments'], issues: [], notes: [] };
    }
    const { unwrapped, repairs } = unwrapArgumentContainers(rawArgs);
    allRepairs.push(...repairs); candidate = unwrapped;
  } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    candidate = { ...(rawArgs as Record<string, unknown>) };
  } else {
    const { unwrapped, repairs } = unwrapArgumentContainers(rawArgs);
    allRepairs.push(...repairs); candidate = unwrapped;
  }
  const schema = (def.parameters ?? {}) as JsonSchema;
  // Wrapper unwrap may still apply to object candidates.
  if (Object.keys(candidate).length === 1 && WRAPPER_KEY_SET.has(Object.keys(candidate)[0]!.toLowerCase())) {
    const { unwrapped, repairs } = unwrapArgumentContainers(candidate);
    allRepairs.push(...repairs); candidate = unwrapped;
  } else if (Array.isArray(rawArgs) && rawArgs.length === 1) {
    const { unwrapped, repairs } = unwrapArgumentContainers(rawArgs);
    allRepairs.push(...repairs); candidate = unwrapped;
  }
  const { normalized, repairs: keyRepairs, conflicts } = normalizeArgumentKeys(candidate, schema);
  allRepairs.push(...keyRepairs); candidate = normalized;
  if (conflicts.length > 0) {
    // Ambiguous intent is refused, not guessed: two values for one slot mean
    // the harness does not know which operation the model authorized.
    return {
      ok: false,
      value: candidate,
      errors: conflicts,
      repairs: allRepairs,
      errorCategory: 'semantic',
      issues: conflicts.map((message) => ({ path: [], code: 'conflicting_alias', category: 'invalid_relational' as IssueCategory, message })),
      notes,
    };
  }
  const { repairs: fieldRepairs, notes: fieldNotes } = applyRepairs(def, candidate, context);
  allRepairs.push(...fieldRepairs); notes.push(...fieldNotes);
  const issues = strictIssues(def, candidate);
  if (issues.length === 0) return { ok: true, value: candidate, errors: [], repairs: allRepairs, issues: [], notes };
  const errors = issues.map((i) => i.message);
  // Preserve a best-effort value for callers that inspect it on failure.
  return { ok: false, value: candidate, errors, repairs: allRepairs, errorCategory: issues.some((i) => i.category === 'invalid_json') ? 'structural' : 'schema', issues, notes };
}

export interface RepairContext {
  /** Canonical provider id, when the caller knows it. Never a credential. */
  provider?: string | null;
  /** Canonical model id (not a wire alias), when the caller knows it. */
  model?: string | null;
}

function repairBucketKey(context?: RepairContext | null): string {
  const provider = context?.provider?.trim() ? context.provider.trim() : 'unknown';
  const model = context?.model?.trim() ? context.model.trim() : 'unknown';
  return `${provider}/${model}`;
}

export interface RepairProviderStats {
  valid: number;
  repaired: number;
  rejected: number;
  /** Executions of calls from this bucket that succeeded / failed. A repaired
   * call counts here only after the tool actually ran (see
   * recordRepairExecutionOutcome), so validation success is never reported
   * as execution success. */
  executionSucceeded: number;
  executionFailed: number;
  byRule: Record<string, number>;
  byCategory: Record<string, number>;
}

export interface RepairStatsSnapshot {
  validUnchanged: number;
  repaired: number;
  rejected: number;
  byRule: Record<string, number>;
  byTool: Record<string, { valid: number; repaired: number; rejected: number; executionSucceeded: number; executionFailed: number }>;
  /** Keyed by `provider/model`; both parts are 'unknown' when the caller
   * supplied no context. Dimensions only — never argument values. */
  byProviderModel: Record<string, RepairProviderStats>;
  /** Rejected calls by model-readable issue category. */
  byCategory: Record<string, number>;
  catalogueVersion: string;
}

const stats = {
  validUnchanged: 0, repaired: 0, rejected: 0,
  byRule: {} as Record<string, number>,
  byTool: {} as Record<string, { valid: number; repaired: number; rejected: number; executionSucceeded: number; executionFailed: number }>,
  byProviderModel: {} as Record<string, RepairProviderStats>,
  byCategory: {} as Record<string, number>,
};
function bucketStats(context?: RepairContext | null): RepairProviderStats {
  return (stats.byProviderModel[repairBucketKey(context)] ??= {
    valid: 0, repaired: 0, rejected: 0, executionSucceeded: 0, executionFailed: 0, byRule: {}, byCategory: {},
  });
}
export function repairStatsSnapshot(): RepairStatsSnapshot {
  return {
    validUnchanged: stats.validUnchanged, repaired: stats.repaired, rejected: stats.rejected,
    byRule: { ...stats.byRule },
    byTool: Object.fromEntries(Object.entries(stats.byTool).map(([k, v]) => [k, { ...v }])),
    byProviderModel: Object.fromEntries(Object.entries(stats.byProviderModel).map(([k, v]) => [k, { ...v, byRule: { ...v.byRule }, byCategory: { ...v.byCategory } }])),
    byCategory: { ...stats.byCategory },
    catalogueVersion: REPAIR_CATALOGUE_VERSION,
  };
}
export function resetRepairStatsForTests(): void {
  stats.validUnchanged = 0; stats.repaired = 0; stats.rejected = 0;
  stats.byRule = {}; stats.byTool = {}; stats.byProviderModel = {}; stats.byCategory = {};
}
function recordOutcome(toolId: string, outcome: 'valid' | 'repaired' | 'rejected', repairs: string[], context?: RepairContext | null, issues?: readonly ModelReadableIssue[]): void {
  const t = (stats.byTool[toolId] ??= { valid: 0, repaired: 0, rejected: 0, executionSucceeded: 0, executionFailed: 0 });
  const bucket = bucketStats(context);
  for (const issue of issues ?? []) {
    stats.byCategory[issue.category] = (stats.byCategory[issue.category] ?? 0) + 1;
    bucket.byCategory[issue.category] = (bucket.byCategory[issue.category] ?? 0) + 1;
  }
  if (outcome === 'valid') { stats.validUnchanged++; t.valid++; bucket.valid++; }
  else if (outcome === 'repaired') {
    stats.repaired++; t.repaired++; bucket.repaired++;
    for (const r of repairs) {
      const rule = r.split(':')[0] ?? r;
      stats.byRule[rule] = (stats.byRule[rule] ?? 0) + 1;
      bucket.byRule[rule] = (bucket.byRule[rule] ?? 0) + 1;
    }
  }
  else { stats.rejected++; t.rejected++; bucket.rejected++; }
}

/**
 * Link a validation outcome to the real execution outcome. Callers invoke
 * this only after a dispatched tool ran, with the same context they passed
 * at validation time. Refused/invalid calls never reach a tool, so they are
 * never counted here — validation success is not execution success.
 */
export function recordRepairExecutionOutcome(toolId: string, context: RepairContext | null | undefined, succeeded: boolean): void {
  const t = (stats.byTool[toolId] ??= { valid: 0, repaired: 0, rejected: 0, executionSucceeded: 0, executionFailed: 0 });
  const bucket = bucketStats(context);
  if (succeeded) { t.executionSucceeded++; bucket.executionSucceeded++; }
  else { t.executionFailed++; bucket.executionFailed++; }
}

export function normalizeAndValidateToolCall(candidate: { id?: string; toolName: string; arguments: unknown; rawArguments?: string; thoughtSignature?: string; context?: RepairContext | null }, availableTools: ToolDefinition[]): ToolCallValidationResult {
  const repairsApplied: string[] = []; const errors: string[] = [];
  const callId = candidate.id || uuidv7(); const originalName = candidate.toolName; const originalArgs = candidate.arguments;
  const { resolvedDef, repairs: nameRepairs, error: nameError } = resolveToolName(candidate.toolName, availableTools);
  repairsApplied.push(...nameRepairs);
  const hintFor = (d: ToolDefinition | null) => d ? schemaHint(d) : availableTools.map((t) => `${t.name}: ${JSON.stringify(t.parameters)}`).join('\n');
  if (!resolvedDef) {
    errors.push(nameError || `Unknown tool "${candidate.toolName}"`);
    recordOutcome(candidate.toolName, 'rejected', repairsApplied, candidate.context, [{ path: [], code: 'tool_name', category: 'tool_unavailable', message: errors[0]! }]);
    return { ok: false, status: 'rejected_unknown_tool', toolDefinition: null, canonicalCall: { id: callId, toolName: candidate.toolName, arguments: {}, ...(candidate.thoughtSignature ? { thoughtSignature: candidate.thoughtSignature } : {}), status: 'failed' }, originalToolName: originalName, originalRawArguments: originalArgs, repairsApplied, errors, errorCategory: 'tool_name', schemaHint: hintFor(null), issues: [{ path: [], code: 'tool_name', category: 'tool_unavailable', message: errors[0]! }] };
  }
  const hasRawText = typeof candidate.rawArguments === 'string' && candidate.rawArguments.trim() !== '';
  const hasParsedArgs = candidate.arguments !== null
    && typeof candidate.arguments === 'object'
    && !Array.isArray(candidate.arguments)
    && Object.keys(candidate.arguments as Record<string, unknown>).length > 0;
  const rawInput = hasRawText || !hasParsedArgs
    ? (candidate.rawArguments !== undefined ? candidate.rawArguments : candidate.arguments)
    : candidate.arguments;
  const outcome = validateToolArguments(resolvedDef, rawInput, candidate.context);
  if (outcome.repairs) repairsApplied.push(...outcome.repairs);
  const hint = schemaHint(resolvedDef);
  if (!outcome.ok) {
    errors.push(...outcome.errors); recordOutcome(resolvedDef.name, 'rejected', repairsApplied, candidate.context, outcome.issues ?? []);
    return { ok: false, status: 'rejected_unrecoverable', toolDefinition: resolvedDef, canonicalCall: { id: callId, toolName: candidate.toolName, arguments: outcome.value, ...(candidate.thoughtSignature ? { thoughtSignature: candidate.thoughtSignature } : {}), status: 'failed' }, originalToolName: originalName, originalRawArguments: originalArgs, repairsApplied, errors, errorCategory: outcome.errorCategory || 'schema', schemaHint: hint, issues: outcome.issues ?? [], notes: outcome.notes ?? [] };
  }
  const isRepaired = repairsApplied.length > 0;
  recordOutcome(resolvedDef.name, isRepaired ? 'repaired' : 'valid', repairsApplied, candidate.context);
  return { ok: true, status: isRepaired ? 'repaired' : 'valid', toolDefinition: resolvedDef, canonicalCall: { id: callId, toolName: resolvedDef.name, arguments: outcome.value, ...(candidate.thoughtSignature ? { thoughtSignature: candidate.thoughtSignature } : {}), status: resolvedDef.requiresApproval ? 'pending_approval' : 'executing' }, originalToolName: originalName, originalRawArguments: originalArgs, repairsApplied, errors: [], schemaHint: hint, issues: [], notes: outcome.notes ?? [] };
}

const schemaHintCache = new WeakMap<ToolDefinition, string>();
export function schemaHint(def: ToolDefinition): string {
  const cached = schemaHintCache.get(def); if (cached !== undefined) return cached;
  let hint = '{}'; try { hint = JSON.stringify(def.parameters, null, 2); } catch { hint = '{}'; }
  schemaHintCache.set(def, hint); return hint;
}

const MAX_RESULT_CHARS = 8000;
export function clampToolOutput(text: string, max = MAX_RESULT_CHARS): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.7)); const tail = text.slice(-Math.floor(max * 0.25));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n… [${omitted} characters omitted — re-run with narrower output if you need the middle] …\n\n${tail}`;
}

export function callSignature(name: string, args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return `${name}:{}`;
  try {
    if (keys.length === 1) return `${name}:${JSON.stringify(args)}`;
    let alreadySorted = true;
    for (let i = 1; i < keys.length; i++) if (keys[i - 1] > keys[i]) { alreadySorted = false; break; }
    if (alreadySorted) return `${name}:${JSON.stringify(args)}`;
    const sortedKeys = keys.sort(); const normalized: Record<string, unknown> = {};
    for (const key of sortedKeys) normalized[key] = args[key];
    try {
      return `${name}:${JSON.stringify(Object.fromEntries(Object.keys(args).sort().map((k) => [k, args[k]])))}`;
    } catch { return `${name}:${String(args)}`; }
  } catch { return `${name}:${String(args)}`; }
}
