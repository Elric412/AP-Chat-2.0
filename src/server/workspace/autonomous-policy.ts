import type { WorkspacePolicy } from '../../workspace/types';

export type WorkspaceIntent = 'required' | 'not_required' | 'ambiguous';

export interface WorkspaceIntentDecision {
  readonly intent: WorkspaceIntent;
  readonly signals: readonly string[];
}

const EXPLANATION_LEAD = /^(?:please\s+)?(?:explain|describe|define|what\s+(?:is|are|does)|why\b|how\s+(?:does|do|did)|tell\s+me\s+about|summarize|compare|translate|list\s+the\s+differences)\b/i;

const WORKSPACE_ACTION = /\b(create|build|implement|develop|make|write|edit|modify|fix|debug|run|test|install|scaffold|generate|analy[sz]e|inspect|refactor|compile|execute|deploy|set\s*up|setup|add|continue|repair|verify)\b/i;

const WORKSPACE_NOUN = /\b(app|application|website|web\s+site|web\s+server|server|project|repository|repo|code|program|script|file|folder|directory|workspace|tool|library|package|test|tests|build|html|css|javascript|typescript|python|react|node|go|rust|csv|json|cli|api|full[- ]stack|landing\s+page|terminal|command|shell|component|page|function|module|class|database|bug)\b/i;

const FILE_EXTENSION = /\.(?:html|css|js|jsx|ts|tsx|py|go|rs|json|md|txt|csv|yaml|yml|toml|sh|sql)\b/i;

const SKILL_SCRIPT = /\b(run|execute)\b[^.]*\b(script|skill)\b/i;

export function classifyWorkspaceIntent(text: string): WorkspaceIntentDecision {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return { intent: 'ambiguous', signals: [] };

  const signals: string[] = [];
  const action = WORKSPACE_ACTION.exec(trimmed);
  if (action) signals.push(`action:${action[1].toLowerCase()}`);
  const noun = WORKSPACE_NOUN.exec(trimmed);
  if (noun) signals.push(`subject:${noun[1].toLowerCase()}`);
  if (FILE_EXTENSION.test(trimmed)) signals.push('subject:file-extension');
  if (SKILL_SCRIPT.test(trimmed)) signals.push('action:skill-script');

  const explanation = EXPLANATION_LEAD.test(trimmed);
  if (explanation && !FILE_EXTENSION.test(trimmed) && !SKILL_SCRIPT.test(trimmed)) {
    if (action && noun) return { intent: 'required', signals };
    // A question about an existing project or workspace is ambiguous: it may
    // need inspection, so it stays lazy instead of creating a workspace now.
    if (noun) return { intent: 'ambiguous', signals: [...signals, 'explanation-lead'] };
    return { intent: 'not_required', signals: [...signals, 'explanation-lead'] };
  }

  if (action && (noun || FILE_EXTENSION.test(trimmed) || SKILL_SCRIPT.test(trimmed))) {
    return { intent: 'required', signals };
  }
  if ((noun || FILE_EXTENSION.test(trimmed)) && /\?$/.test(trimmed)) {
    return { intent: 'ambiguous', signals };
  }
  if (action || noun) return { intent: 'ambiguous', signals };
  return { intent: 'not_required', signals };
}

/**
 * Administrator-authorized defaults for automatically created workspaces.
 *
 * The isolated profile is the default and never falls back silently. A host
 * administrator can explicitly authorize a controlled local-first profile and
 * dependency installation through deployment environment variables; anything
 * else stays refused with the real limitation reported.
 */
export function autonomousWorkspacePolicy(
  env: Record<string, string | undefined> = typeof process === 'undefined' ? {} : process.env,
): Partial<WorkspacePolicy> {
  const profile = (env.AP_CHAT_WORKSPACE_PROFILE ?? '').trim().toLowerCase();
  const flag = (name: string): boolean => {
    const value = (env[name] ?? '').trim().toLowerCase();
    return value === '1' || value === 'true' || value === 'yes';
  };
  return {
    ...(profile === 'trusted-local' ? { executionProfile: 'trusted-local' as const } : {}),
    ...(profile === 'isolated' ? { executionProfile: 'isolated' as const } : {}),
    ...(flag('AP_CHAT_WORKSPACE_ALLOW_INSTALL') ? { allowDependencyInstall: true } : {}),
    ...(flag('AP_CHAT_WORKSPACE_ALLOW_GIT_COMMIT') ? { allowGitCommit: true } : {}),
  };
}

/** True when a deployment explicitly authorizes less-isolated local execution. */
export function isTrustedLocalAuthorized(
  env: Record<string, string | undefined> = typeof process === 'undefined' ? {} : process.env,
): boolean {
  return (env.AP_CHAT_WORKSPACE_PROFILE ?? '').trim().toLowerCase() === 'trusted-local';
}
