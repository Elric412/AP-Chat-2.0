/**
 * Compound shell commands, planned without a shell.
 *
 * `run_shell` executes exactly one simple command: neither sandbox has a shell
 * interpreter. A model that writes `mkdir -p out && echo hi > out/a.txt` used to
 * reach the executor as a single command whose second word was `&&` — which
 * either failed with a misleading "file not found" or listed a file literally
 * named `&&`. Splitting is what makes ordinary shell habits work:
 *
 *   - `a ; b`      run b after a, whatever a returned
 *   - `a && b`     run b only if a succeeded
 *   - `a || b`     run b only if a failed
 *   - `a > f`, `a >> f`  write a's stdout to a file in the sandbox
 *   - `a 2>&1`     stderr is already returned separately, so this is a no-op
 *
 * What cannot be executed faithfully is refused with the working alternative
 * instead of being silently misread: pipes (there is no stdin to feed), command
 * substitution, background execution, input redirection and newlines.
 *
 * The security property is unchanged: every stage is still one plain command,
 * which each surface's existing allow-list parses and checks on its own.
 */

export interface ShellStage {
  /** One simple command, still quoted as the user/model wrote it. */
  command: string;
  /** How this stage is reached from the previous one. */
  after: 'start' | 'then' | 'and' | 'or' | 'pipe';
  /** Leading KEY=VALUE assignments scoped to this stage (omitted when none). */
  env?: Record<string, string>;
  /** When set, this stage's stdout is written to `path` instead of returned. */
  redirect?: { path: string; append: boolean };
  /** True when stdout was sent to `/dev/null`. */
  discardStdout?: boolean;
  /** When set, this stage's stderr is written to `path` instead of returned. */
  stderrRedirect?: { path: string; append: boolean };
  /** True when stderr was sent to `/dev/null`. */
  discardStderr?: boolean;
}

export interface ParseShellOptions {
  /** Allow `|` pipelines between stages, passing prior stdout as next stage stdin. */
  allowPipes?: boolean;
}

export type ShellPlan =
  | { ok: true; stages: ShellStage[] }
  | { ok: false; error: string };

type RedirectOp = '>' | '>>' | '2>' | '2>>' | '&>' | '&>>';

type Token =
  | { kind: 'word'; value: string; raw: string }
  | { kind: 'op'; value: ';' | '&&' | '||' | '|' | RedirectOp };

const PIPE_ERROR = [
  'Pipes are not supported: the sandbox has no shell, so `|` cannot feed one command into the next.',
  'Use the file-reading command directly instead (`head -n 20 file`, `grep pattern file`, `sort file`),',
  'or use run_code with Python/JavaScript to process the output. Nothing was run.',
].join(' ');

function tokenize(
  script: string,
  options: ParseShellOptions = {},
): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  const tokens: Token[] = [];
  let word = '';
  let raw = '';
  let started = false;
  let quote: '"' | "'" | null = null;

  const pushWord = () => {
    if (!started) return;
    tokens.push({ kind: 'word', value: word, raw });
    word = '';
    raw = '';
    started = false;
  };

  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;

    if (quote) {
      if (char === '\\' && quote === '"' && index + 1 < script.length) {
        const nextChar = script[index + 1]!;
        if (nextChar === '"' || nextChar === '\\') {
          word += nextChar;
          raw += char + nextChar;
          index += 1;
          continue;
        }
      }
      if (char === quote) quote = null;
      else word += char;
      raw += char;
      continue;
    }

    if (char === '\\' && index + 1 < script.length) {
      const nextChar = script[index + 1]!;
      if (nextChar === '\n' || nextChar === '\r') {
        return {
          ok: false,
          error: 'Newlines are not supported: send one command line at a time, or use run_code for a multi-line program. Nothing was run.',
        };
      }
      word += nextChar;
      raw += char + nextChar;
      started = true;
      index += 1;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      raw += char;
      continue;
    }

    if (char === '\n' || char === '\r') {
      return {
        ok: false,
        error: 'Newlines are not supported: send one command line at a time, or use run_code for a multi-line program. Nothing was run.',
      };
    }

    // Inline `#` comment outside quotes when starting a word (beginning of line or after whitespace).
    if (char === '#' && !started && (index === 0 || /\s/.test(script[index - 1]!))) {
      break;
    }

    if (/\s/.test(char)) {
      pushWord();
      continue;
    }

    if (char === '`') {
      return {
        ok: false,
        error: 'Backtick command substitution is not supported. Compute the value with run_code and pass it as a literal argument. Nothing was run.',
      };
    }

    if (char === '$' && script[index + 1] === '(') {
      return {
        ok: false,
        error: 'Command substitution `$(…)` is not supported. Compute the value with run_code and pass it as a literal argument. Nothing was run.',
      };
    }

    if (char === '<') {
      return {
        ok: false,
        error: 'Input redirection `<` is not supported. Name the file as an argument instead (for example `grep pattern file`). Nothing was run.',
      };
    }

    if (char === '&') {
      if (script[index + 1] === '&') {
        pushWord();
        tokens.push({ kind: 'op', value: '&&' });
        index += 1;
        continue;
      }
      if (script[index + 1] === '>') {
        pushWord();
        if (script[index + 2] === '>') {
          tokens.push({ kind: 'op', value: '&>>' });
          index += 2;
        } else {
          tokens.push({ kind: 'op', value: '&>' });
          index += 1;
        }
        continue;
      }
      return {
        ok: false,
        error: 'Background execution `&` is not supported: the sandbox is synchronous. Use run_shell once per command. Nothing was run.',
      };
    }

    if (char === '|') {
      if (script[index + 1] === '|') {
        pushWord();
        tokens.push({ kind: 'op', value: '||' });
        index += 1;
        continue;
      }
      if (!options.allowPipes) {
        return { ok: false, error: PIPE_ERROR };
      }
      pushWord();
      tokens.push({ kind: 'op', value: '|' });
      continue;
    }

    if (char === ';') {
      pushWord();
      tokens.push({ kind: 'op', value: ';' });
      continue;
    }

    if (char === '>') {
      // Drop `2>&1` because stderr is already captured separately from stdout.
      if (script.slice(index - 1, index + 3) === '2>&1') {
        const inlineFd = started && word === '2';
        const flushedFd = !started
          && tokens[tokens.length - 1]?.kind === 'word'
          && tokens[tokens.length - 1]!.value === '2';
        if (inlineFd || flushedFd) {
          if (inlineFd) {
            word = '';
            raw = '';
            started = false;
          } else {
            tokens.pop();
          }
          index += 3;
          continue;
        }
      }

      // Only unquoted `1` or `2` directly touching `>` acts as an fd prefix so `echo 2 > out.txt` keeps `'2'`.
      if (started && word === raw && (word === '1' || word === '2')) {
        const fd = word;
        word = '';
        raw = '';
        started = false;
        if (script[index + 1] === '>') {
          tokens.push({ kind: 'op', value: fd === '2' ? '2>>' : '>>' });
          index += 1;
        } else {
          tokens.push({ kind: 'op', value: fd === '2' ? '2>' : '>' });
        }
        continue;
      }

      pushWord();
      if (script[index + 1] === '>') {
        tokens.push({ kind: 'op', value: '>>' });
        index += 1;
        continue;
      }
      tokens.push({ kind: 'op', value: '>' });
      continue;
    }

    word += char;
    raw += char;
    started = true;
  }

  if (quote) {
    return { ok: false, error: `Unclosed ${quote === '"' ? 'double' : 'single'} quote. Nothing was run.` };
  }
  pushWord();
  return { ok: true, tokens };
}

/**
 * Split a command line into the simple commands it can be executed as, or
 * explain why it cannot be run faithfully.
 */
export function parseShellScript(script: string, options: ParseShellOptions = {}): ShellPlan {
  const trimmed = script.trim();
  if (!trimmed) return { ok: false, error: 'Empty command.' };

  const tokenized = tokenize(trimmed, options);
  if (!tokenized.ok) return tokenized;

  const stages: ShellStage[] = [];
  let words: Array<Extract<Token, { kind: 'word' }>> = [];
  let after: ShellStage['after'] = 'start';
  let redirect: ShellStage['redirect'] | undefined;
  let discardStdout = false;
  let stderrRedirect: ShellStage['stderrRedirect'] | undefined;
  let discardStderr = false;
  let pendingRedirect: RedirectOp | null = null;

  const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/s;
  const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;

  const isUnsafeRedirectTarget = (target: string): boolean => {
    if (target.startsWith('/') || target.includes('..') || WINDOWS_ABS_RE.test(target) || target.includes('\\')) {
      return true;
    }
    return false;
  };

  const finishStage = (next: ShellStage['after']): string | null => {
    const stageEnv: Record<string, string> = {};
    let cmdStart = 0;
    while (cmdStart < words.length - 1) {
      const candidate = words[cmdStart]!;
      const rawKeyMatch = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(candidate.raw);
      const match = rawKeyMatch ? ENV_ASSIGNMENT_RE.exec(candidate.value) : null;
      if (!match) break;
      const eq = candidate.value.indexOf('=');
      stageEnv[candidate.value.slice(0, eq)] = candidate.value.slice(eq + 1);
      cmdStart += 1;
    }
    const command = words.slice(cmdStart).map((token) => token.raw).join(' ').trim();
    if (!command) return 'A command is missing before the next operator. Nothing was run.';
    const hasEnv = Object.keys(stageEnv).length > 0;
    stages.push({
      command,
      after,
      ...(hasEnv ? { env: stageEnv } : {}),
      ...(redirect ? { redirect } : {}),
      ...(discardStdout ? { discardStdout: true } : {}),
      ...(stderrRedirect ? { stderrRedirect } : {}),
      ...(discardStderr ? { discardStderr: true } : {}),
    });
    words = [];
    redirect = undefined;
    discardStdout = false;
    stderrRedirect = undefined;
    discardStderr = false;
    after = next;
    return null;
  };

  for (const token of tokenized.tokens) {
    if (token.kind === 'word') {
      if (pendingRedirect) {
        const isNullSink = token.value === '/dev/null';
        if (!isNullSink && isUnsafeRedirectTarget(token.value)) {
          return { ok: false, error: `Redirect target "${token.value}" must be a path inside the sandbox. Nothing was run.` };
        }
        const append = pendingRedirect === '>>' || pendingRedirect === '2>>' || pendingRedirect === '&>>';
        if (pendingRedirect === '>' || pendingRedirect === '>>') {
          if (isNullSink) discardStdout = true;
          else redirect = { path: token.value, append };
        } else if (pendingRedirect === '2>' || pendingRedirect === '2>>') {
          if (isNullSink) discardStderr = true;
          else stderrRedirect = { path: token.value, append };
        } else {
          if (isNullSink) {
            discardStdout = true;
            discardStderr = true;
          } else {
            redirect = { path: token.value, append };
            stderrRedirect = { path: token.value, append };
          }
        }
        pendingRedirect = null;
        continue;
      }
      words.push(token);
      continue;
    }

    switch (token.value) {
      case '>':
      case '>>': {
        if (pendingRedirect) return { ok: false, error: 'A redirect needs a file path. Nothing was run.' };
        if (words.length === 0) return { ok: false, error: 'A redirect needs a command before it. Nothing was run.' };
        if (redirect || discardStdout) return { ok: false, error: 'Only one redirect per command is supported. Nothing was run.' };
        pendingRedirect = token.value;
        break;
      }
      case '2>':
      case '2>>': {
        if (pendingRedirect) return { ok: false, error: 'A redirect needs a file path. Nothing was run.' };
        if (words.length === 0) return { ok: false, error: 'A redirect needs a command before it. Nothing was run.' };
        if (stderrRedirect || discardStderr) return { ok: false, error: 'Only one stderr redirect per command is supported. Nothing was run.' };
        pendingRedirect = token.value;
        break;
      }
      case '&>':
      case '&>>': {
        if (pendingRedirect) return { ok: false, error: 'A redirect needs a file path. Nothing was run.' };
        if (words.length === 0) return { ok: false, error: 'A redirect needs a command before it. Nothing was run.' };
        if (redirect || discardStdout || stderrRedirect || discardStderr) {
          return { ok: false, error: 'Only one redirect per command is supported. Nothing was run.' };
        }
        pendingRedirect = token.value;
        break;
      }
      case '|': {
        if (pendingRedirect) return { ok: false, error: 'A redirect needs a file path. Nothing was run.' };
        if (!options.allowPipes) return { ok: false, error: PIPE_ERROR };
        if (redirect || discardStdout) return { ok: false, error: 'Redirect cannot precede a pipe; put redirection at the end of the pipeline.' };
        const error = finishStage('pipe');
        if (error) return { ok: false, error };
        break;
      }
      case ';':
      case '&&':
      case '||': {
        if (pendingRedirect) return { ok: false, error: 'A redirect needs a file path. Nothing was run.' };
        const error = finishStage(token.value === ';' ? 'then' : token.value === '&&' ? 'and' : 'or');
        if (error) return { ok: false, error };
        break;
      }
      default:
        return { ok: false, error: PIPE_ERROR };
    }
  }

  if (pendingRedirect) return { ok: false, error: 'A redirect needs a file path. Nothing was run.' };
  if (words.length === 0) {
    return { ok: false, error: 'The command ends with an operator; nothing follows it. Nothing was run.' };
  }
  const error = finishStage('start');
  if (error) return { ok: false, error };
  return { ok: true, stages };
}

export interface ShellStageHostResult {
  status: string;
  stdout: string;
  stderr: string;
  error?: string;
  changedFiles?: string[];
  exitCode?: number | null;
  signal?: string | null;
  durationMs?: number;
}

/** One simple command, as the surface that owns the sandbox runs it. */
export interface ShellStageHost {
  run(command: string, stdin?: string, env?: Record<string, string>): Promise<ShellStageHostResult>;
  read(path: string): string | null;
  write(path: string, content: string): void;
}

export interface ShellStageRun {
  command: string;
  status: 'success' | 'error' | 'skipped';
  stdout: string;
  stderr: string;
  exitCode?: number | null;
  signal?: string | null;
  durationMs?: number;
}

export interface ShellSequenceResult {
  status: 'success' | 'error';
  stdout: string;
  stderr: string;
  error?: string;
  exitCode?: number | null;
  signal?: string | null;
  changedFiles: string[];
  steps: ShellStageRun[];
}

/**
 * Run the stages of a plan in order, honouring `&&` / `||` / `|` and redirects.
 *
 * A skipped stage is reported as skipped rather than as a success: the model
 * uses these lines to decide what is left to do.
 */
export async function executeShellStages(
  stages: readonly ShellStage[],
  host: ShellStageHost,
): Promise<ShellSequenceResult> {
  const steps: ShellStageRun[] = [];
  const changed = new Set<string>();
  let lastFailed = false;
  let pipeInput: string | undefined;
  let pipeFailed = false;
  let pipeFirstError: string | null = null;

  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]!;
    const inPipe = stage.after === 'pipe';
    const feedsPipe = stages[i + 1]?.after === 'pipe';
    if (!inPipe) {
      pipeFailed = false;
      pipeFirstError = null;
    }
    const reached = inPipe
      ? !lastFailed
      : stage.after === 'and'
        ? !lastFailed
        : stage.after === 'or'
          ? lastFailed
          : true;
    if (!reached) {
      steps.push({ command: stage.command, status: 'skipped', stdout: '', stderr: '' });
      if (inPipe && pipeFailed) {
        lastFailed = true;
      }
      pipeInput = undefined;
      continue;
    }

    const result = await host.run(
      stage.command,
      inPipe ? (pipeInput ?? '') : undefined,
      stage.env,
    );
    const ok = result.status === 'success';
    if (!ok && (inPipe || feedsPipe)) {
      pipeFailed = true;
      if (!pipeFirstError) {
        pipeFirstError = result.stderr.trim()
          ? `${stage.command}: ${result.stderr.trim()}`
          : `${stage.command} failed`;
      }
    }
    for (const file of result.changedFiles ?? []) changed.add(file);
    let stdout = result.stdout;
    let stderr = result.stderr;

    if (stage.redirect) {
      const previous = stage.redirect.append ? host.read(stage.redirect.path) ?? '' : '';
      const separator = previous && stdout && !previous.endsWith('\n') ? '\n' : '';
      host.write(stage.redirect.path, previous + separator + stdout);
      changed.add(stage.redirect.path);
      stdout = '';
    } else if (stage.discardStdout) {
      stdout = '';
    }

    if (stage.stderrRedirect) {
      const sharedTarget = stage.redirect?.path === stage.stderrRedirect.path;
      const previous = (stage.stderrRedirect.append || sharedTarget)
        ? host.read(stage.stderrRedirect.path) ?? ''
        : '';
      const separator = previous && stderr && !previous.endsWith('\n') ? '\n' : '';
      host.write(stage.stderrRedirect.path, previous + separator + stderr);
      changed.add(stage.stderrRedirect.path);
      stderr = '';
    } else if (stage.discardStderr) {
      stderr = '';
    }

    if (feedsPipe) {
      pipeInput = stdout;
      stdout = '';
    } else {
      pipeInput = undefined;
    }

    steps.push({
      command: stage.command,
      status: ok ? 'success' : 'error',
      stdout,
      stderr,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.signal !== undefined ? { signal: result.signal } : {}),
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    });
    lastFailed = !ok || (inPipe && pipeFailed);
  }

  const executed = steps.filter((step) => step.status !== 'skipped');
  const last = executed[executed.length - 1];
  const failedAtEnd = last?.status === 'error' || pipeFailed;
  const errorText = pipeFirstError
    ?? (last?.stderr.trim()
      ? `${last.command}: ${last.stderr.trim()}`
      : last
        ? `${last.command} failed`
        : undefined);
  return {
    status: failedAtEnd ? 'error' : 'success',
    stdout: executed.map((step) => step.stdout).filter((text) => text.length > 0).join('\n'),
    stderr: executed.map((step) => step.stderr).filter((text) => text.length > 0).join('\n'),
    changedFiles: [...changed],
    ...(last?.exitCode !== undefined ? { exitCode: last.exitCode } : {}),
    ...(last?.signal !== undefined ? { signal: last.signal } : {}),
    ...(failedAtEnd && errorText ? { error: errorText } : {}),
    steps,
  };
}
