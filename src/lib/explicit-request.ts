/**
 * Deterministic detection of explicit user invocations.
 *
 * A user who writes an exact command or names a specific skill is giving an
 * instruction, not a topic. This parser keeps that distinction in one place so
 * task routing, skill composition and prompt contracts read the same answer.
 * Pure string logic; no model, no network.
 */

export interface ExplicitCommandRequest {
  /** The command exactly as requested, with quotes preserved. */
  readonly command: string;
  /** How the command was supplied in the message. */
  readonly source: 'line' | 'backtick' | 'code-fence';
}

const SHELL_COMMANDS = new Set([
  'npx', 'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'node', 'deno', 'python', 'python3', 'pip', 'pip3',
  'git', 'curl', 'wget', 'docker', 'kubectl', 'bash', 'sh', 'zsh', 'make', 'cmake', 'cargo', 'go',
  'rustc', 'tsc', 'vitest', 'jest', 'pytest', 'uv', 'poetry', 'brew', 'apt', 'apt-get', 'sudo',
  'ls', 'cat', 'mkdir', 'cp', 'mv', 'rm', 'touch', 'echo', 'sed', 'awk', 'grep', 'find', 'chmod',
  'ssh', 'scp', 'tar', 'unzip', 'java', 'mvn', 'gradle', 'dotnet', 'php', 'ruby', 'perl', 'code',
]);

const INVOCATION_VERB = /\b(?:run|execute|invoke)\b\s+/i;
const FOLLOWING_INSTRUCTION = /^(?:and\s+|then\s+)?(?:follow|read|open|check|use|ensure|resolve|verify|report|share|show|return|redirect|inspect|apply|continue|do|paste|provide|tell|let|run|execute|install|explain|summari[sz]e|analy[sz]e|review)\b/i;

function commandHead(command: string): string {
  const trimmed = command.trim().replace(/^[$>#]\s*/, '');
  const first = trimmed.split(/\s+/)[0] ?? '';
  return first.replace(/^["']|["']$/g, '');
}

function looksLikeCommand(command: string): boolean {
  const trimmed = command.trim().replace(/^[$>#]\s*/, '');
  if (!trimmed) return false;
  const head = commandHead(trimmed);
  if (SHELL_COMMANDS.has(head.toLowerCase())) return true;
  if (/^(?:\.{0,2}\/|~\/|[A-Za-z]:\\)/.test(head)) return true;
  // A command with an obvious shell operator or flag is still command-shaped.
  return /\s--?[A-Za-z][\w-]*/.test(trimmed) && /^[a-z0-9._/-]+$/i.test(head);
}

/**
 * Read one shell command from `start` until a top-level sentence boundary or
 * an instruction conjunction. Quotes are respected so arguments survive.
 */
function scanCommand(text: string, start: number): { command: string; end: number } {
  let index = start;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  while (index < text.length) {
    const char = text[index]!;
    if (escaped) {
      escaped = false;
      index += 1;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      index += 1;
      continue;
    }
    const rest = text.slice(index);
    if (char === '\n' || char === '\r' || char === ';') break;
    if (rest.startsWith(' and ') && FOLLOWING_INSTRUCTION.test(rest.slice(5).trimStart())) break;
    if (rest.startsWith(' then ') && FOLLOWING_INSTRUCTION.test(rest.slice(6).trimStart())) break;
    if (char === '.' && (index + 1 >= text.length || /\s/.test(text[index + 1]!))) break;
    if (char === '!' || char === '?') {
      if (index + 1 >= text.length || /\s/.test(text[index + 1]!)) break;
    }
    index += 1;
  }
  const raw = text.slice(start, index).trim().replace(/[.,;]+$/, '').trim();
  return { command: raw, end: index };
}

/**
 * Detect an explicit request to execute a command. Returns null when the user
 * only asks about a command or pastes code without asking for execution.
 */
export function extractExplicitCommand(text: string): ExplicitCommandRequest | null {
  if (!text) return null;

  // 1. Fenced shell block with an explicit execution verb in the message.
  const fence = /```(?:bash|sh|shell|zsh|console|powershell)?\s*\n([\s\S]*?)```/i.exec(text);
  if (fence && /\b(?:run|execute|invoke)\b/i.test(text) && !/\b(?:do not|don't|without|never)\s+(?:run|execute)\b/i.test(text)) {
    const command = fence[1]!.trim().replace(/^\$\s*/gm, '');
    if (command && looksLikeCommand(command.split('\n')[0] ?? command)) {
      return { command, source: 'code-fence' };
    }
  }

  // 2. Inline backtick command: run `npx ...` (imperative only, so
  // "explain how to run `npx ...`" is not misread as an execution request).
  const backtick = /(?:^|[.!?\n]\s*)(?:please\s+)?(?:run|execute|invoke)\s+(?:the\s+command\s+)?`([^`\n]+)`/i.exec(text);
  if (backtick) {
    const command = backtick[1]!.trim();
    if (looksLikeCommand(command)) return { command, source: 'backtick' };
  }

  // 3. Plain instruction: "Run npx ..." at the start or after sentence/newline.
  const verb = new RegExp(`(?:^|[.!?\\n]\\s*)(?:please\\s+)?${INVOCATION_VERB.source}`, 'gi');
  let match: RegExpExecArray | null;
  while ((match = verb.exec(text)) !== null) {
    // Skip negated requests ("do not run ...").
    const prefix = text.slice(Math.max(0, match.index - 24), match.index);
    if (/\b(?:do\s+not|don't|never|without)\s*$/i.test(prefix)) continue;
    const verbMatch = /\b(?:run|execute|invoke)\b\s+/i.exec(match[0]);
    if (!verbMatch) continue;
    const start = match.index + (verbMatch.index ?? 0) + verbMatch[0].length;
    if (start >= text.length) continue;
    const scanned = scanCommand(text, start);
    if (!scanned.command || !looksLikeCommand(scanned.command)) continue;
    return { command: scanned.command, source: 'line' };
  }

  // 4. Bare command line: a message that is itself a shell invocation, or a
  // line that invokes a CLI with an explicit flag (for example
  // `npx skills use <repo> --skill "wayfinder"`). Such a line is already an
  // imperative; it has no separate prose verb and must not be routed as a topic.
  const bare = text.trim().replace(/^[$>#]\s*/, '').replace(/^`([\s\S]+)`$/, '$1').trim();
  if (bare && !/\n/.test(bare) && looksLikeCommand(bare) && /(?:^|\s)--?[A-Za-z][\w-]*/.test(bare)) {
    return { command: bare, source: 'line' };
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[$>#]\s*/, '');
    if (!line || !looksLikeCommand(line)) continue;
    if (!/(?:^|\s)--?[A-Za-z][\w-]*/.test(line)) continue;
    // A flag-bearing line that starts with a real command is a command even
    // when the user did not write "run" in front of it.
    const head = commandHead(line).toLowerCase();
    if (SHELL_COMMANDS.has(head)) return { command: line, source: 'line' };
  }

  return null;
}

function normalizeSkillRef(value: string): string {
  return value.trim().replace(/^["']|["']$/g, '').replace(/^\/+/, '').toLowerCase();
}

/**
 * Extract skills the user explicitly named. Supports `--skill "name"`,
 * `/skill:name`, `@name`, `use the name skill`, and `skill: name`.
 */
export function extractExplicitSkillRefs(text: string): string[] {
  if (!text) return [];
  const refs: string[] = [];
  const add = (value: string | undefined) => {
    if (!value) return;
    const cleaned = normalizeSkillRef(value);
    if (cleaned && !refs.includes(cleaned)) refs.push(cleaned);
  };

  for (const match of text.matchAll(/--skill(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9@/_.:-]+))/gi)) {
    add(match[1] ?? match[2] ?? match[3]);
  }
  for (const match of text.matchAll(/(?:^|\s)\/skill:([A-Za-z0-9@/_.:-]+)/gi)) add(match[1]);
  for (const match of text.matchAll(/(?:^|\s)@([A-Za-z0-9][A-Za-z0-9@/_.:-]*)/g)) {
    const candidate = match[1];
    // Ignore email-like or path-like false positives: @domain tokens after a word.
    if (candidate && !candidate.includes('.')) add(candidate);
    else if (candidate && /^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(candidate) === false) add(candidate);
  }
  // `$skill-name` invocation syntax.
  for (const match of text.matchAll(/(?:^|\s)\$([A-Za-z][A-Za-z0-9_.:-]*)/g)) {
    const candidate = match[1];
    if (candidate && candidate.length >= 2) add(candidate);
  }
  // "use the <name> skill". A lowercase adjective like "generated" is not a
  // skill name; quoted, capitalized or hyphenated names are accepted as is.
  const skillWordStop = new Set([
    'generated', 'following', 'above', 'below', 'same', 'new', 'current', 'selected',
    'available', 'custom', 'local', 'external', 'this', 'that', 'the', 'a', 'an', 'skill',
    'skills', 'named', 'called', 'output', 'next', 'previous', 'first', 'last', 'main',
  ]);
  for (const match of text.matchAll(/\b(?:use|load|apply|invoke|follow|run)\s+(?:the\s+)?(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9][A-Za-z0-9_.-]*))\s+skill\b/gi)) {
    const quoted = match[1] ?? match[2];
    const bare = match[3];
    if (quoted) {
      add(quoted);
    } else if (bare) {
      if (skillWordStop.has(bare.toLowerCase())) continue;
      if (bare === bare.toLowerCase() && !bare.includes('-') && !bare.includes('_')) continue;
      add(bare);
    }
  }
  for (const match of text.matchAll(/\bskill\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9_.-]*)/gi)) add(match[1]);

  return refs;
}

export interface SkillCliInvocation {
  readonly repository?: string;
  readonly skills: readonly string[];
}

/** Parse `npx skills use <repo> --skill <name>` style invocations. */
export function extractSkillCliInvocation(command: string): SkillCliInvocation | null {
  if (!/\bskills?\s+(?:use|run|add|install)\b/i.test(command)) return null;
  const skills = extractExplicitSkillRefs(command);
  const repo = /(?:skills?\s+(?:use|run|add|install))\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(command);
  return {
    ...(repo ? { repository: repo[1] ?? repo[2] ?? repo[3] } : {}),
    skills,
  };
}

/** True when the requirement asks to run a real command, not to describe one. */
export function isExplicitCommandRequest(text: string): boolean {
  return extractExplicitCommand(text) !== null;
}

/**
 * Execution contract for explicit command/skill requests. Kept short and
 * concrete; it states what must happen, not how the model should feel.
 */
export function buildExplicitTaskDirective(rawText: string): string {
  const command = extractExplicitCommand(rawText);
  const skills = extractExplicitSkillRefs(rawText);
  if (!command && skills.length === 0) return '';
  const lines: string[] = ['<explicit_request_contract>'];
  if (command) {
    lines.push(`The user explicitly requested execution of this command: ${command.command}`);
    lines.push('Execute it through the real workspace shell. Do not replace execution with an explanation, an installation guide, or a proposal.');
    lines.push('Capture stdout, stderr and the exact exit code. If output is large, redirect it to a file under the workspace (for example .tmp/<name>.log) and read the complete file in chunks; never rely on a truncated tail.');
    lines.push('Read any supporting files the command generates, resolve relative paths from the directory the output names, and report only what actually ran and what the output said.');
    lines.push('If the command did not run or failed, say so and give the exit code and stderr. Never claim completion from command text alone.');
  }
  if (skills.length > 0) {
    lines.push(`The user explicitly named this skill: ${skills.join(', ')}. Use that skill. Automatic skill selection must not replace it, and disable-model-invocation does not block an explicit user request.`);
    lines.push('Resolve the named skill from its exact source (the command output, repository, or local install). If it is not available locally, do not substitute a different local skill that has a similar description.');
    lines.push('Read the skill\'s complete instructions and supporting files before acting. Follow its actual workflow; if it requires information the user did not provide, ask for that information instead of inventing an integration.');
  }
  lines.push('</explicit_request_contract>');
  return lines.join('\n');
}
