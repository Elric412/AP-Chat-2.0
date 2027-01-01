/**
 * Verify before claiming.
 *
 * A final answer that says "created config.ts" when no file tool ever succeeded
 * is the most damaging kind of wrong answer: the user believes the work exists.
 * The gym already asks for a passing check after a mutation; this checks the
 * narrower, cheaper claim: did the tool the sentence names actually run and
 * succeed in this run?
 *
 * It is deliberately conservative — it only inspects claims that name an action
 * and (for file claims) a path — so ordinary prose is never flagged.
 */

import type { ToolCall, ToolResult } from '../types/messages';

export interface Invocation {
  call: ToolCall;
  result: ToolResult;
}

const FILE_PATH = /\b[\w./-]+\.(?:ts|tsx|js|jsx|py|md|json|css|html|txt|yml|yaml|sh)\b/;

const FILE_CLAIM = /\b(created|wrote|written|saved|updated|edited|modified|deleted|removed|renamed)\b/i;
/**
 * An execution the answer reports as its own completed work.
 *
 * Only first-person past tense counts. "You can run the tests" or "built with
 * Vite" describe the world rather than work this run did, and matching them
 * cost an extra model round trip plus a "[Partial answer]" block the model
 * never wrote on ordinary answers.
 */
const EXEC_CLAIM = /\b(?:i|we)(?:['’]ve|\s+have)?\s+(?:just\s+|already\s+|successfully\s+|now\s+)?(?:ran|executed|installed|built|tested)\b/i;

const FILE_TOOLS = new Set(['write_file', 'edit_file']);
const EXEC_TOOLS = new Set(['run_code', 'run_shell', 'install_package']);

/** Tools that succeeded in this run, by name. */
function succeeded(invocations: readonly Invocation[]): Set<string> {
  const names = new Set<string>();
  for (const invocation of invocations) {
    if (!invocation.result.isError) names.add(invocation.call.toolName);
  }
  return names;
}

/**
 * Claims in the final text that name an action with no confirming tool result.
 * Returns short descriptions, not rewritten prose.
 *
 * `offeredTools` is the set of tools this run could have called. A claim is
 * only checked when the tool that would confirm it was actually offered: on a
 * tool-less chat turn nothing can be verified, so asking for the observation
 * spends a whole extra model round trip and then stamps a "[Partial answer]"
 * note onto an answer that never claimed any work. Omit the argument to check
 * every claim regardless.
 */
export function findUnverifiedClaims(
  text: string,
  invocations: readonly Invocation[],
  offeredTools?: readonly string[],
): string[] {
  if (!text.trim()) return [];
  const ran = succeeded(invocations);
  const offered = offeredTools ? new Set(offeredTools) : null;
  const couldRun = (tools: ReadonlySet<string>): boolean =>
    offered ? [...tools].some((tool) => offered.has(tool)) : true;
  const fileVerifiable = couldRun(FILE_TOOLS);
  const execVerifiable = couldRun(EXEC_TOOLS);
  const claims: string[] = [];

  // One sentence at a time, so a supported claim cannot vouch for a neighbour.
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const fileClaim = fileVerifiable && FILE_CLAIM.test(sentence) && FILE_PATH.test(sentence);
    if (fileClaim && ![...FILE_TOOLS].some((tool) => ran.has(tool))) {
      claims.push(`"${sentence.trim().slice(0, 160)}" needs a successful write_file or edit_file result.`);
      continue;
    }
    const execClaim = execVerifiable && EXEC_CLAIM.test(sentence) && !fileClaim;
    if (execClaim && ![...EXEC_TOOLS].some((tool) => ran.has(tool))) {
      claims.push(`"${sentence.trim().slice(0, 160)}" needs a successful run_shell, run_code or install_package result.`);
    }
  }

  return claims.slice(0, 3);
}

/** The single follow-up question. Names the missing observation, not a lecture. */
export function claimNudge(unverified: readonly string[]): string {
  return [
    'Before answering, confirm these statements with a tool result:',
    ...unverified.map((claim) => `- ${claim}`),
    '',
    'Either run the action now and report its real result, or rewrite the answer so it does not claim it happened.',
  ].join('\n');
}

/** Suffix applied when the claim is still unconfirmed after the follow-up. */
export function unverifiedSuffix(unverified: readonly string[]): string {
  return [
    '',
    '',
    '[Partial answer: these claims were not confirmed by a tool result —',
    ...unverified.map((claim) => `- ${claim}`),
    ']',
  ].join('\n');
}
