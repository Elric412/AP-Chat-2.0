import type {
  AdaptiveCategory,
  AdaptiveClassification,
  AdaptiveComplexity,
  AdaptiveSignals,
  AdaptiveStage,
} from './types';

interface CategoryRule {
  readonly category: AdaptiveCategory;
  readonly stage: AdaptiveStage;
  readonly pattern: RegExp;
  readonly weight: number;
  readonly label: string;
}

const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    category: 'security',
    stage: 'explore',
    pattern: /\b(security|vulnerab|xss|csrf|ssrf|sqli|injection|authz|authn|privilege|secret|cve|audit|threat)\b/i,
    weight: 3.4,
    label: 'security or authorization audit signals',
  },
  {
    category: 'debug',
    stage: 'build',
    pattern: /\b(debug|bug|error|exception|stack\s*trace|crash|failing|failed|regression|broken|fix\s+(the|this|a)\b|root\s*cause|why\s+is\s+.+\s+failing)\b/i,
    weight: 3.1,
    label: 'failure diagnosis or bug-fix request',
  },
  {
    category: 'verify',
    stage: 'verify',
    pattern: /\b(verify|check|validate|lint|typecheck|tsc|build\s+pass|run\s+checks?|smoke\s*test|confirm\s+that)\b/i,
    weight: 2.9,
    label: 'verification or check execution request',
  },
  {
    category: 'test',
    stage: 'verify',
    pattern: /\b(tests?|vitest|jest|playwright|pytest|unit\s*test|integration\s*test|e2e|coverage)\b/i,
    weight: 2.9,
    label: 'test authoring or suite validation request',
  },
  {
    category: 'review',
    stage: 'report',
    pattern: /\b(code\s*review|review\s+(this|the|my|our)|pr\s+review|diff\s+review|audit\s+changes|critique)\b/i,
    weight: 3.0,
    label: 'read-only review or critique request',
  },
  {
    category: 'performance',
    stage: 'verify',
    pattern: /\b(perf|performance|latency|benchmark|optimi[sz]e|slow|memory\s*leak|profile\s+cpu|bundle\s*size)\b/i,
    weight: 2.8,
    label: 'performance measurement or optimization signals',
  },
  {
    category: 'architect',
    stage: 'plan',
    pattern: /\b(architect|architecture|system\s*design|schema|contract|migration\s*path|trade-?offs?|rfc)\b/i,
    weight: 2.8,
    label: 'architecture or contract design request',
  },
  {
    category: 'plan',
    stage: 'plan',
    pattern: /\b(plan|roadmap|steps?|break\s*down|strategy|how\s+should\s+(we|i)\s+(build|approach|structure)|propose)\b/i,
    weight: 2.5,
    label: 'planning or phased design request',
  },
  {
    category: 'ui',
    stage: 'build',
    pattern: /\b(ui|ux|css|tailwind|layout|component|drawer|modal|animation|transition|framer|aria|responsive|mobile)\b/i,
    weight: 2.6,
    label: 'UI or interaction design implementation',
  },
  {
    category: 'docs',
    stage: 'build',
    pattern: /\b(readme|docs|documentation|changelog|api\s*doc|guide|jsdoc)\b/i,
    weight: 2.4,
    label: 'documentation authoring or sync request',
  },
  {
    category: 'research',
    stage: 'explore',
    pattern: /\b(research|compare|citations?|sources?|state\s+of\s+the\s+art|latest|benchmarks?\s+across)\b/i,
    weight: 2.6,
    label: 'multi-source research or comparison signals',
  },
  {
    category: 'explore',
    stage: 'explore',
    pattern: /\b(find|search|where\s+is|inspect|locate|trace|explain\s+how|walk\s+through|list\s+files)\b/i,
    weight: 2.2,
    label: 'codebase or source inspection signals',
  },
  {
    category: 'orchestrate',
    stage: 'plan',
    pattern: /\b(parallel|delegate|sub-?agents?|multiple\s+workstreams|end-to-end\s+across)\b/i,
    weight: 2.5,
    label: 'multi-workstream delegation signals',
  },
  {
    category: 'implement',
    stage: 'build',
    pattern: /\b(implement|build|create|add|write|refactor|update|modify|edit|wire|integrate|migrate|remove|relocate)\b/i,
    weight: 2.4,
    label: 'implementation or codebase edit request',
  },
];

const CODE_HINT = /([`'"]{1}[^`'"]+\.[a-z0-9]{1,5}[`'"]{0,1}|\bsrc\/|\bpackages\/|```)/i;

export function classifyAdaptiveTask(signals: AdaptiveSignals): AdaptiveClassification {
  const prompt = signals.prompt.trim();
  const factors: string[] = [];

  if (signals.mode === 'research') {
    factors.push('Research execution mode active');
    return {
      category: 'research',
      complexity: 'high',
      stage: 'explore',
      confidence: 0.9,
      factors,
    };
  }

  if (signals.requestedVerification || signals.mutatedWorkspace) {
    factors.push(signals.mutatedWorkspace ? 'Workspace mutated in prior step' : 'Verification stage requested');
    return {
      category: 'verify',
      complexity: 'medium',
      stage: 'verify',
      confidence: 0.85,
      factors,
    };
  }

  if ((signals.previousToolFailures ?? 0) >= 2) {
    factors.push('Multiple recent tool failures suggest root-cause debugging');
    return {
      category: 'debug',
      complexity: 'high',
      stage: 'build',
      confidence: 0.84,
      factors,
    };
  }

  let bestRule: CategoryRule | null = null;
  let bestScore = 0;
  let runnerUpScore = 0;
  const matchedLabels: string[] = [];

  for (const rule of CATEGORY_RULES) {
    if (!rule.pattern.test(prompt)) continue;
    let score = rule.weight;
    if (rule.category === 'implement' && signals.sandboxEnabled) score += 0.4;
    if ((rule.category === 'explore' || rule.category === 'debug') && CODE_HINT.test(prompt)) score += 0.35;
    matchedLabels.push(rule.label);
    if (score > bestScore) {
      runnerUpScore = bestScore;
      bestScore = score;
      bestRule = rule;
    } else if (score > runnerUpScore) {
      runnerUpScore = score;
    }
  }

  const wordCount = prompt ? prompt.split(/\s+/).length : 0;
  const hasCodeHints = CODE_HINT.test(prompt);
  const complexity: AdaptiveComplexity =
    wordCount > 110 || (hasCodeHints && wordCount > 45) || (signals.turnCount ?? 0) > 6
      ? 'high'
      : wordCount > 24 || hasCodeHints || signals.hasAttachments
        ? 'medium'
        : 'low';

  if (!bestRule) {
    if (complexity === 'low') {
      factors.push('Short conversational prompt with no workspace mutation cues');
      return {
        category: 'qa',
        complexity: 'low',
        stage: 'direct',
        confidence: 0.82,
        factors,
      };
    }
    factors.push('General multi-sentence request without narrow specialist cues');
    return {
      category: signals.mode === 'agent' && signals.sandboxEnabled ? 'implement' : 'qa',
      complexity,
      stage: signals.mode === 'agent' && signals.sandboxEnabled ? 'build' : 'direct',
      confidence: 0.62,
      factors,
    };
  }

  if (matchedLabels.length > 0) {
    factors.push(...matchedLabels.slice(0, 3));
  }
  if (hasCodeHints) factors.push('Prompt references concrete file paths or code spans');
  if (signals.hasAttachments) {
    factors.push(`Includes ${(signals.attachmentTypes ?? ['file']).join(', ')} attachment(s)`);
  }

  const margin = Math.max(0, bestScore - runnerUpScore);
  const rawConfidence = Math.min(0.96, 0.58 + bestScore * 0.08 + margin * 0.08);
  const confidence = Math.round(rawConfidence * 100) / 100;

  return {
    category: bestRule.category,
    complexity,
    stage: bestRule.stage,
    confidence,
    factors,
  };
}
