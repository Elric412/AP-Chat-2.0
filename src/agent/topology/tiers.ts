/**
 * Tier planning.
 *
 * Tier 0 is the in-browser sandbox: Pyodide (Python) and a Web Worker
 * (JavaScript). It has no network, no native processes and no compiler, so a
 * request that needs any of those is honestly reported as needing Tier 1
 * instead of being run with different semantics.
 *
 * The checks are deliberately conservative. An unfamiliar shell command stays
 * local (the sandbox shell already explains which commands it supports); only
 * a recognizable network, toolchain or compilation requirement promotes the
 * request. That keeps the planner from silently changing behavior for ordinary
 * `ls`/`grep`/`cat` work.
 */

import type {
  ExecutionIntent,
  ExecutionPlan,
  ExecutionTier,
  TierCapabilities,
} from './types';

// No `/g`: these are used with `.test()`, and a global regex would carry
// `lastIndex` between calls and skip matches.
const NETWORK_SHELL = /\b(curl|wget|nc|netcat|ssh|scp|sftp|rsync|telnet|dig|nslookup)\b/;
const NETWORK_PACKAGE = /\b(apt|apt-get|brew|apk|yum|dnf|pacman)\b|\b(pip3?|npm|pnpm|yarn)\s+(install|add|i)\b/;
const NETWORK_GIT = /\bgit\s+(clone|fetch|pull|push|ls-remote|submodule)\b/;

const TOOLCHAIN_SHELL = /\b(node|deno|bun|npm|npx|pnpm|yarn|tsc|cargo|rustc|go|gcc|g\+\+|clang|make|cmake|javac|java|dotnet|ruby|php|swift|kotlinc|pytest)\b/;

const PYTHON_NATIVE = /(^|\n)\s*(import|from)\s+(socket|ssl|http\.client|urllib\.request|requests|aiohttp|httpx|subprocess|multiprocessing|ctypes|ftplib|smtplib|telnetlib|xmlrpc)\b/;
const PYTHON_SPAWN = /\bos\.(system|popen|exec[lv]p?e?|spawn[lv]p?)\s*\(/;
const JS_NETWORK = /\b(fetch|XMLHttpRequest|WebSocket)\s*\(/;
const JS_NATIVE = /require\(\s*['"](net|http|https|child_process|dgram|tls|dns|worker_threads)['"]\s*\)|from\s+['"](node:)?(net|http|https|child_process|dgram|tls|dns|worker_threads)['"]/;

/** Network egress requirements, by language. */
export function requiresNetwork(intent: ExecutionIntent): boolean {
  if (intent.language === 'shell') {
    const command = intent.command ?? '';
    return NETWORK_SHELL.test(command) || NETWORK_PACKAGE.test(command) || NETWORK_GIT.test(command);
  }
  const source = intent.code ?? '';
  if (intent.language === 'python') return PYTHON_NATIVE.test(source);
  if (intent.language === 'javascript' || intent.language === 'typescript') return JS_NETWORK.test(source);
  return false;
}

/**
 * Native processes, other runtimes and compilation. All require Tier 1: the
 * browser sandbox has neither a process table nor a compiler.
 */
export function requiresCompilation(intent: ExecutionIntent): boolean {
  if (intent.language === 'typescript') return true;
  if (intent.language === 'shell') {
    const command = intent.command ?? '';
    return TOOLCHAIN_SHELL.test(command);
  }
  const source = intent.code ?? '';
  if (intent.language === 'python') return PYTHON_SPAWN.test(source);
  if (intent.language === 'javascript') return JS_NATIVE.test(source);
  return false;
}

function plan(
  tier: ExecutionTier,
  capabilities: TierCapabilities,
  reason: string,
  network: boolean,
  compilation: boolean,
): ExecutionPlan {
  return {
    tier,
    available: tier === 'local' || capabilities.remoteAvailable,
    reason,
    requiresNetwork: network,
    requiresCompilation: compilation,
  };
}

/** Decide where one execution request belongs, and whether it can run at all. */
export function planExecution(
  intent: ExecutionIntent,
  capabilities: TierCapabilities,
): ExecutionPlan {
  const network = requiresNetwork(intent);
  const compilation = requiresCompilation(intent);

  if (intent.language === 'typescript') {
    return plan(
      'remote', capabilities,
      'TypeScript must be compiled; Tier 0 executes plain JavaScript only',
      network, compilation,
    );
  }
  if (network) {
    return plan(
      'remote', capabilities,
      'the request needs network egress, which Tier 0 strips',
      network, compilation,
    );
  }
  if (compilation) {
    return plan(
      'remote', capabilities,
      'the request needs a native runtime or compiler that Tier 0 does not provide',
      network, compilation,
    );
  }
  return plan('local', capabilities, 'runs in the local WebAssembly/Worker sandbox', network, compilation);
}

/**
 * Explanation returned to the model when a Tier 1 plan has no relay.
 *
 * The model has to be able to act on this without trying the same call again
 * or asking the user for permission, so the refusal names the concrete local
 * alternative for the language it refused.
 */
export function explainMissingRelay(intent: ExecutionIntent, plan: ExecutionPlan): string {
  const alternative = intent.language === 'shell'
    ? 'Do the same step with run_code (Python or JavaScript reads and writes the same /sandbox files), or make separate run_shell calls using only the supported commands.'
    : intent.language === 'typescript'
      ? 'Send plain JavaScript instead: run_code with language "javascript". TypeScript is not compiled in the local sandbox, so annotations must be removed.'
      : 'Use run_code with Python or JavaScript over the same /sandbox files, and drop the network, native-process or compiler call.';
  return [
    `[tier-1 required] This ${intent.language} request cannot run in the local sandbox: ${plan.reason}.`,
    'Tier 0 supports Python and JavaScript with no network, native processes or TypeScript compilation.',
    'No remote execution relay is configured for this session, so the request was NOT run.',
    `Recover in this chat: ${alternative}`,
    'This is a sandbox tier limit, not a permission problem: do not ask the user to approve it, and do not retry the same call.',
  ].join('\n');
}
