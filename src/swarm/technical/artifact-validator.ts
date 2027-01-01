/**
 * Deterministic technical artifact and claim validation.
 *
 * The goal is general correctness evidence, not a Redis-only patch: parse
 * fenced code, check language/API invariants where they can be established
 * mechanically, and flag performance or user-constraint claims that have no
 * supporting evidence.
 */

export type TechnicalSeverity = 'critical' | 'major' | 'minor';

export interface TechnicalIssue {
  kind:
    | 'syntax'
    | 'undefined_symbol'
    | 'api_misuse'
    | 'algorithm_invariant'
    | 'runtime_compatibility'
    | 'incomplete_code'
    | 'unit_mismatch';
  severity: TechnicalSeverity;
  language?: string;
  message: string;
  line?: number;
}

export interface ClaimIssue {
  kind: 'unsupported_performance_claim' | 'invented_user_constraint' | 'unverified_result_claim';
  severity: TechnicalSeverity;
  message: string;
  excerpt: string;
}

export interface CodeBlock {
  language: string;
  code: string;
  startLine: number;
}

export interface TechnicalValidationReport {
  codeBlocks: CodeBlock[];
  issues: TechnicalIssue[];
  claims: ClaimIssue[];
  critical: boolean;
  hasCode: boolean;
  confidenceScore: number;
}

const LUA_BUILTINS = new Set([
  'assert', 'collectgarbage', 'dofile', 'error', 'getmetatable', 'ipairs', 'load', 'loadstring',
  'next', 'pairs', 'pcall', 'print', 'rawequal', 'rawget', 'rawlen', 'rawset', 'require', 'select',
  'setmetatable', 'tonumber', 'tostring', 'type', 'unpack', 'xpcall',
  'cjson', 'cmsgpack', 'struct', 'bit', 'redis', 'KEYS', 'ARGV',
]);
const LUA_CONTROL = new Set(['if', 'for', 'while', 'function', 'elseif', 'return', 'local', 'then', 'do', 'end', 'not', 'and', 'or']);

export function extractCodeBlocks(text: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  const regex = /```([a-zA-Z0-9_+-]*)[^\n]*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const startLine = text.slice(0, match.index).split('\n').length;
    blocks.push({ language: (match[1] || '').toLowerCase(), code: match[2] ?? '', startLine });
  }
  return blocks;
}

export function bracketsBalanced(code: string): boolean {
  const stack: string[] = [];
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  let quote: string | null = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; i++; }
      continue;
    }
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
    if (ch === '-' && next === '-') { lineComment = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch);
    else if (pairs[ch]) {
      if (stack.pop() !== pairs[ch]) return false;
    }
  }
  return stack.length === 0;
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split('\n').length;
}

function validateLua(block: CodeBlock, issues: TechnicalIssue[]): void {
  const { code, language } = block;
  if (!bracketsBalanced(code)) {
    issues.push({ kind: 'syntax', severity: 'critical', language, message: 'Unbalanced brackets or strings in Lua code.' });
  }
  const isRedisScript = /redis\.(?:call|pcall)\s*\(/i.test(code);

  // Undefined bare function calls.
  const definitions = new Set<string>();
  const paramNames = new Set<string>();
  for (const m of code.matchAll(/\blocal\s+function\s+([A-Za-z_]\w*)/g)) definitions.add(m[1]!);
  for (const m of code.matchAll(/\bfunction\s+([A-Za-z_][\w.:]*)/g)) {
    const name = m[1]!.includes('.') ? m[1]!.split('.').pop()! : m[1]!;
    definitions.add(name);
  }
  for (const m of code.matchAll(/\b(?:local\s+)?([A-Za-z_]\w*)\s*=\s*function/g)) definitions.add(m[1]!);
  for (const m of code.matchAll(/\bfunction\s*[A-Za-z_][\w.:]*\s*\(([^)]*)\)/g)) {
    for (const p of (m[1] ?? '').split(',')) {
      const name = p.trim();
      if (/^[A-Za-z_]\w*$/.test(name)) paramNames.add(name);
    }
  }
  for (const m of code.matchAll(/(?:^|\n)\s*local\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)/g)) {
    for (const name of m[1]!.split(',')) definitions.add(name.trim());
  }
  const callRegex = /(^|[^.\w:])([A-Za-z_]\w*)\s*\(/g;
  let call: RegExpExecArray | null;
  while ((call = callRegex.exec(code)) !== null) {
    const name = call[2]!;
    if (LUA_CONTROL.has(name) || LUA_BUILTINS.has(name) || definitions.has(name) || paramNames.has(name)) continue;
    // Library calls have a dot before them and are matched without the prefix.
    issues.push({
      kind: 'undefined_symbol',
      severity: 'critical',
      language,
      message: `Lua call to undefined function "${name}()".`,
      line: lineOf(code, call.index),
    });
  }

  // Redis scripting constraints (Redis embeds Lua 5.1).
  if (/\btable\.unpack\s*\(/.test(code)) {
    issues.push({
      kind: 'runtime_compatibility',
      severity: 'critical',
      language,
      message: 'table.unpack is Lua 5.2+; Redis embeds Lua 5.1, where unpack is the global.',
    });
  }
  if (isRedisScript || /token.?bucket/i.test(code)) {
    // HMGET returns a Lua array, never a scalar.
    const hmgetAssignments = Array.from(code.matchAll(/local\s+([A-Za-z_]\w*)\s*=\s*(?:redis\.(?:call|pcall)\s*\(\s*['"]HMGET['"]|tonumber\s*\(\s*redis\.(?:call|pcall)\s*\(\s*['"]HMGET['"])/gi));
    for (const m of hmgetAssignments) {
      const isDirectTonumber = /tonumber\s*\(/.test(m[0]);
      if (isDirectTonumber) {
        issues.push({
          kind: 'api_misuse',
          severity: 'critical',
          language,
          message: 'tonumber(redis.call("HMGET", ...)) treats the HMGET reply array as a scalar.',
        });
        continue;
      }
      const varName = m[1]!;
      const usageRegex = new RegExp(`(?<![\\w.])${varName}\\s*(?:==|~=|<=|>=|[+\\-*/])|tonumber\\s*\\(\\s*${varName}\\s*\\)`, 'g');
      if (usageRegex.test(code)) {
        issues.push({
          kind: 'api_misuse',
          severity: 'major',
          language,
          message: `HMGET result "${varName}" is a Lua table/array; it must be indexed (for example ${varName}[1]) before scalar use.`,
        });
      }
    }
    // TIME returns {seconds, microseconds}; using the table as a number is wrong.
    const timeAssign = /local\s+([A-Za-z_]\w*)\s*=\s*redis\.(?:call|pcall)\s*\(\s*['"]TIME['"]\s*\)/i.exec(code);
    if (timeAssign) {
      const v = timeAssign[1]!;
      const timeUsage = new RegExp(`(?<![\\w.])${v}\\s*(?:[+\\-*/]|==|~=|<=|>=)|tonumber\\s*\\(\\s*${v}\\s*\\)`, 'g');
      if (timeUsage.test(code)) {
        issues.push({
          kind: 'api_misuse',
          severity: 'critical',
          language,
          message: `Redis TIME returns a {seconds, microseconds} table; "${v}" cannot be used as a scalar number.`,
        });
      }
    }
    // Token bucket capacity invariant: refill must clamp to bucket capacity.
    const tokenAssign = /([A-Za-z_]\w*)\s*=\s*([^\n;]*\+[^\n;]*(?:elapsed|delta|lua_?time|microseconds|refill|rate)[^\n;]*)/gi;
    let tokenMatch: RegExpExecArray | null;
    while ((tokenMatch = tokenAssign.exec(code)) !== null) {
      const lhs = tokenMatch[1]!;
      const rhs = tokenMatch[2]!;
      if (!/(?:token|avail|current|level|count|balance|bucket)/i.test(lhs) && !/(?:rate|elapsed|refill|lua_?time)/i.test(rhs)) continue;
      const stmtStart = Math.max(0, tokenMatch.index - 120);
      const lineEnd = code.indexOf('\n', tokenMatch.index + tokenMatch[0].length);
      const around = code.slice(stmtStart, lineEnd === -1 ? code.length : lineEnd + 120);
      const clamped = /math\.min\s*\(/i.test(tokenMatch[0])
        || /\bif\s+[^\n]*>\s*(?:capacity|limit|burst|max)[^\n]*then\s+[^\n]*=\s*(?:capacity|limit|burst|max)/i.test(around)
        || new RegExp(`\\b${lhs}\\s*=\\s*math\\.min\\s*\\(`, 'i').test(around);
      if (!clamped) {
        issues.push({
          kind: 'algorithm_invariant',
          severity: 'critical',
          language,
          message: 'Token refill adds tokens without clamping to bucket capacity (0 <= tokens <= capacity).',
          line: lineOf(code, tokenMatch.index),
        });
      }
      if (!/\b(?:elapsed|delta|now|time|microseconds|seconds)\b/i.test(around)) {
        issues.push({
          kind: 'algorithm_invariant',
          severity: 'major',
          language,
          message: 'Token refill has no elapsed-time derivation; refill arithmetic cannot be verified.',
          line: lineOf(code, tokenMatch.index),
        });
      }
    }
    // Expire units: EXPIRE takes seconds, PEXPIRE takes milliseconds.
    for (const m of code.matchAll(/redis\.(?:call|pcall)\s*\(\s*['"](EXPIRE|PEXPIRE|PEXPIREAT|EXPIREAT)['"]\s*,\s*[^,]+,\s*([^)\n]+)/gi)) {
      const command = m[1]!.toUpperCase();
      const arg = m[2]!.trim();
      if ((command.startsWith('EXPIRE') || command === 'PEXPIRE') && command === 'EXPIRE' && /(?:ms|millis|_ms|\*\s*1000)/i.test(arg)) {
        issues.push({
          kind: 'unit_mismatch',
          severity: 'critical',
          language,
          message: `EXPIRE expects seconds but receives a millisecond expression (${arg}); use PEXPIRE for milliseconds.`,
        });
      }
      if (command === 'PEXPIRE' && /(?:seconds?|\bsec\b)/i.test(arg) && !/ms|millis/i.test(arg)) {
        issues.push({
          kind: 'unit_mismatch',
          severity: 'major',
          language,
          message: `PEXPIRE expects milliseconds but receives a seconds expression (${arg}); use EXPIRE for seconds.`,
        });
      }
    }
  }

  if (/\bTODO\b|\bFIXME\b|\.\.\.\s*$/m.test(code)) {
    issues.push({
      kind: 'incomplete_code',
      severity: 'major',
      language,
      message: 'Code contains placeholders/TODOs instead of a complete implementation.',
    });
  }
}

function validatePython(block: CodeBlock, issues: TechnicalIssue[]): void {
  const { code, language } = block;
  if (!bracketsBalanced(code)) {
    issues.push({ kind: 'syntax', severity: 'critical', language, message: 'Unbalanced brackets or strings in Python code.' });
  }
  if (/\bos\.(?:getenv|environ)\b/.test(code) && !/^\s*(?:import\s+os\b|from\s+os\s+import\b)/m.test(code)) {
    issues.push({
      kind: 'undefined_symbol',
      severity: 'critical',
      language,
      message: 'os.getenv/os.environ is used without importing os.',
    });
  }
  // Redis-py eval signature: eval(script, numkeys, *keys_and_args).
  for (const m of code.matchAll(/\b(?:redis|r|client)\s*\.\s*eval\s*\(([\s\S]*?)\)/g)) {
    const args = m[1] ?? '';
    // Count top-level commas.
    let depth = 0;
    let commas = 0;
    for (const ch of args) {
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (ch === ',' && depth === 0) commas++;
    }
    if (commas < 1) {
      issues.push({
        kind: 'api_misuse',
        severity: 'critical',
        language,
        message: 'redis.eval() requires at least a script and a numkeys argument.',
      });
    }
    if (/\.\.\.\s*$/.test(args) || /["']<[^>]+>["']/.test(args) || /script\s*=\s*(?:None|""|'')\b/.test(args)) {
      issues.push({
        kind: 'incomplete_code',
        severity: 'critical',
        language,
        message: 'redis.eval() receives an incomplete or placeholder script.',
      });
    }
  }
  // A complete Eval call needs the script to contain Redis commands when it is inline.
  for (const m of code.matchAll(/\b(?:redis|r|client)\s*\.\s*eval\s*\(\s*(?:"""|'''|"|')([\s\S]*?)(?:"""|'''|"|')\s*,/g)) {
    const script = m[1] ?? '';
    if (script.trim().length > 0 && /redis\.(?:call|pcall)/i.test(script) === false && /token|bucket|rate/i.test(script)) {
      issues.push({
        kind: 'api_misuse',
        severity: 'major',
        language,
        message: 'Inline Lua script passed to redis.eval() does not call Redis commands.',
      });
    }
  }
  if (/\bTODO\b|\bFIXME\b|pass\s*#\s*rest/i.test(code)) {
    issues.push({ kind: 'incomplete_code', severity: 'major', language, message: 'Python code contains placeholders/TODOs.' });
  }
}

function validateJavaScript(block: CodeBlock, issues: TechnicalIssue[]): void {
  const { code, language } = block;
  if (!bracketsBalanced(code)) {
    issues.push({ kind: 'syntax', severity: 'critical', language, message: 'Unbalanced brackets or strings in JavaScript code.' });
  }
  const stripped = code
    .replace(/^\s*import\s[^\n]*$/gm, '')
    .replace(/^\s*export\s+(default\s+)?/gm, '')
    .replace(/\binterface\s+\w+\s*\{[\s\S]*?\}/g, '')
    .replace(/:\s*[A-Za-z_][\w<>[\]|&, ]*(?=\s*[=,);])/g, '');
  if (language === 'js' || language === 'javascript') {
    try {
      new Function(stripped);
    } catch (error) {
      issues.push({
        kind: 'syntax',
        severity: 'critical',
        language,
        message: `JavaScript syntax check failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  if (/\bTODO\b|\bFIXME\b|\.\.\.\s*$/m.test(code) || /rest of (?:the )?(?:code|implementation) here/i.test(code)) {
    issues.push({ kind: 'incomplete_code', severity: 'major', language, message: 'JavaScript code contains placeholders/TODOs.' });
  }
}

function languageFamily(language: string): 'lua' | 'python' | 'js' | 'other' {
  if (language === 'lua' || language === 'redis' || language === 'redis-lua') return 'lua';
  if (language === 'python' || language === 'py') return 'python';
  if (language === 'js' || language === 'javascript' || language === 'ts' || language === 'typescript' || language === 'tsx' || language === 'jsx') return 'js';
  return 'other';
}

const PERF_NUMBER = /(\d[\d,]*(?:\.\d+)?)\s*(req\/s|rps|qps|requests?\s+per\s+second|(?:jobs?|tasks?|items?|messages?|events?|operations?|ops?)\s+per\s+second|ops\/s|ms|milliseconds|µs|microseconds|p95|p99|p50|gb|mb|kb)\b/i;
const EVIDENCE_MARKER = /\b(measured|benchmark(?:ed)?|observed|tested|verified|reported|source|per\s+https?:|see\s+https?:|command:|result[s]?:)\b/i;
const QUALIFIED_MARKER = /\b(assum\w*|for\s+example|example\s+target|proposed|hypothetical|illustrative|recommended\s+default|placeholder|not\s+(?:a\s+)?benchmark)\b/i;

export function extractUserConstraintNumbers(task: string): Set<string> {
  const out = new Set<string>();
  for (const m of task.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(req\/s|rps|qps|requests?\s+per\s+second|(?:jobs?|tasks?|items?|messages?|events?|operations?|ops?)\s+per\s+second|ms|milliseconds|p95|p99|seconds?|minutes?)\b/gi)) {
    out.add(m[1]!.replace(/,/g, ''));
  }
  return out;
}

export function validateClaims(output: string, userTask: string): ClaimIssue[] {
  const issues: ClaimIssue[] = [];
  const taskNumbers = extractUserConstraintNumbers(userTask);
  const sentences = output.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

  for (const sentence of sentences) {
    const perfMatch = PERF_NUMBER.exec(sentence);
    if (!perfMatch) continue;
    const number = perfMatch[1]!.replace(/,/g, '');
    const excerpt = sentence.slice(0, 240);
    const attributesToUser = /\b(your\s+(?:stated|specified|requested|required)|you\s+(?:stated|specified|asked\s+for|required)|as\s+(?:you\s+)?requested|per\s+your\s+(?:requirement|constraint|request))\b/i.test(sentence);
    if (attributesToUser && !taskNumbers.has(number)) {
      issues.push({
        kind: 'invented_user_constraint',
        severity: 'critical',
        message: `Claims the user specified "${perfMatch[0]}", but the original task did not state that target.`,
        excerpt,
      });
      continue;
    }
    if (attributesToUser && taskNumbers.has(number)) {
      // A real user target is still not a measured result.
      if (!EVIDENCE_MARKER.test(sentence)) {
        issues.push({
          kind: 'unsupported_performance_claim',
          severity: 'minor',
          message: `User target "${perfMatch[0]}" is stated without treating it as a requirement rather than a measured result.`,
          excerpt,
        });
      }
      continue;
    }
    if (!EVIDENCE_MARKER.test(sentence) && !QUALIFIED_MARKER.test(sentence)) {
      issues.push({
        kind: 'unsupported_performance_claim',
        severity: 'critical',
        message: `Unsupported performance claim "${perfMatch[0]}" has no measurement or source.`,
        excerpt,
      });
    }
  }

  // Completion claims are checked by the finalization gate; here catch
  // verification claims made inside worker output without any evidence.
  for (const sentence of sentences) {
    if (/\b(all|every)\s+(?:sub-?tasks?|requirements?|tests?)\s+(?:were\s+|are\s+|have\s+been\s+)?(?:completed|verified|passed)\b/i.test(sentence)
      && !EVIDENCE_MARKER.test(sentence)) {
      issues.push({
        kind: 'unverified_result_claim',
        severity: 'major',
        message: 'Claims complete verification without supporting evidence.',
        excerpt: sentence.slice(0, 240),
      });
    }
  }
  return issues;
}

export function validateTechnicalOutput(output: string, userTask = ''): TechnicalValidationReport {
  const codeBlocks = extractCodeBlocks(output);
  const issues: TechnicalIssue[] = [];
  for (const block of codeBlocks) {
    const family = languageFamily(block.language);
    if (family === 'lua') validateLua(block, issues);
    else if (family === 'python') validatePython(block, issues);
    else if (family === 'js') validateJavaScript(block, issues);
    else {
      if (!bracketsBalanced(block.code)) {
        issues.push({ kind: 'syntax', severity: 'major', language: block.language, message: 'Unbalanced brackets in code block.' });
      }
    }
  }
  if (codeBlocks.length === 0 && /\b(?:implementation|script|function)\b/i.test(output) && /\b(?:TODO|rest of (?:the )?code|pseudocode)\b/i.test(output)) {
    issues.push({ kind: 'incomplete_code', severity: 'major', message: 'Output describes code with placeholders and no complete code block.' });
  }

  // Cross-text compatibility claim: Redis embeds Lua 5.1.
  if (/redis\s*(?:v(?:ersion)?\s*)?(?:[4-9](?:\.\d+)?)\b/i.test(output) && /\blua\s*5\.[2-9]\+?/i.test(output)) {
    issues.push({
      kind: 'runtime_compatibility',
      severity: 'critical',
      message: 'Redis embeds Lua 5.1, not Lua 5.2+; the stated runtime compatibility is wrong.',
    });
  }

  const claims = validateClaims(output, userTask);
  const critical = issues.some((i) => i.severity === 'critical') || claims.some((c) => c.severity === 'critical');
  const major = issues.some((i) => i.severity === 'major') || claims.some((c) => c.severity === 'major');
  const confidenceScore = critical ? 0.2 : major ? 0.55 : 1;

  return {
    codeBlocks,
    issues,
    claims,
    critical,
    hasCode: codeBlocks.length > 0,
    confidenceScore,
  };
}

/** Produce a deterministic correction block for unsupported claims in a final answer. */
export function buildClaimCorrectionNotice(report: TechnicalValidationReport): string {
  if (report.claims.length === 0 && report.issues.length === 0) return '';
  const lines: string[] = [];
  for (const claim of report.claims) {
    lines.push(`- ${claim.kind.replace(/_/g, ' ')}: ${claim.message}`);
  }
  for (const issue of report.issues) {
    lines.push(`- ${issue.kind.replace(/_/g, ' ')}: ${issue.message}`);
  }
  return `\n\n---\n**Validation findings (deterministic checks):**\n${lines.map((l) => `- ${l.replace(/^- /, '')}`).join('\n')}\nTreat affected code or numbers as unverified until corrected.`;
}
