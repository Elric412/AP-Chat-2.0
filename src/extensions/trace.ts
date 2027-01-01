/**
 * Routing diagnostics helpers. Compact enough for a trace panel, complete
 * enough to answer "why was this selected, rejected or skipped?".
 */

import type {
  DesignRoutingDecision,
  ExtensionPlan,
  ExtensionRoutingTrace,
  SkillRoutingDecision,
} from '../types/extensions';

export function explainSkillDecision(decision: SkillRoutingDecision): string[] {
  const lines: string[] = [];
  lines.push(`Intent: ${decision.taskIntent}; authority: ${decision.policy.authority}; auto-select allowed: ${decision.policy.autoSelectAllowed ? 'yes' : 'no'}.`);
  if (decision.commandExecution.detected) {
    lines.push(`Command execution: ${decision.commandExecution.command ?? 'skills CLI'}${decision.commandExecution.note ? ` (${decision.commandExecution.note})` : ''}.`);
  }
  for (const ref of decision.explicitReferences) {
    lines.push(`Explicit skill "${ref.raw}" (${ref.source}): ${ref.status === 'resolved' ? `resolved to ${ref.resolvedId}` : 'not found; no substitute used'}.`);
  }
  if (decision.selected.length === 0) {
    lines.push(`No skill selected: ${decision.abstainReason ?? 'no candidate met the threshold'}.`);
  }
  for (const item of decision.selected) {
    lines.push(`Selected ${item.name} [${item.invocation}/${item.policy}] score=${item.score.toFixed(2)}: ${item.reasons.slice(0, 4).join(', ')}.`);
  }
  for (const item of decision.rejected.slice(0, 8)) {
    lines.push(`Rejected ${item.id}: ${item.reason}${item.score !== undefined ? ` (score ${item.score.toFixed(2)})` : ''}.`);
  }
  return lines;
}

export function explainDesignDecision(decision: DesignRoutingDecision): string[] {
  const lines: string[] = [];
  lines.push(`Intent: ${decision.intent}${decision.surface ? `; surface: ${decision.surface}` : ''}; application mode: ${decision.applicationMode ?? 'none'}.`);
  for (const ref of decision.explicitReferences) {
    lines.push(`Explicit design "${ref.raw}": ${ref.status === 'resolved' ? `resolved to ${ref.designSystemId}${ref.matchedBy ? ` (${ref.matchedBy})` : ''}` : 'not found; no substitute used'}.`);
  }
  if (decision.primary) {
    lines.push(`Primary design: ${decision.primary.name} (${decision.primary.id}), sections=${decision.primary.sections.length}, hash=${decision.primary.hash || 'n/a'}: ${decision.selectionReason}`);
    lines.push(`Reason codes: ${decision.primary.reasonCodes.join(', ')}.`);
  } else {
    lines.push(`No design system loaded: ${decision.selectionReason}`);
  }
  for (const item of decision.supplementary) {
    lines.push(`Supplementary design: ${item.name} (${item.id}) — ${item.reasonCodes.join(', ')}.`);
  }
  if (decision.projectContext) {
    lines.push(`Project context: framework=${decision.projectContext.framework ?? 'unknown'}, design.md=${decision.projectContext.designMdPath ?? 'none'}, tailwind=${decision.projectContext.tailwind ? 'yes' : 'no'}, libraries=${decision.projectContext.componentLibraries.join(',') || 'none'}.`);
  }
  if (decision.projectOverride) {
    lines.push(`Explicit override: ${decision.projectOverride.requestedId} replaces project design ${decision.projectOverride.overriddenId}; do not silently revert.`);
  }
  if (decision.needsClarification) lines.push('Clarification required before applying multiple or missing systems.');
  for (const item of decision.excluded.slice(0, 8)) {
    lines.push(`Excluded ${item.designSystemId}: ${item.reason}.`);
  }
  return lines;
}

export function explainRoutingTrace(trace: ExtensionRoutingTrace): string[] {
  return [
    `Task intent: ${trace.taskIntent.kind} (ui=${trace.taskIntent.ui ? 'yes' : 'no'}); mode=${trace.mode}; provider=${trace.provider}.`,
    ...explainSkillDecision(trace.skills).map((line) => `[skills] ${line}`),
    ...explainDesignDecision(trace.design).map((line) => `[design] ${line}`),
    `Loaded resources: ${trace.loadedResources.length}; rejected: ${trace.rejected.length}; status: ${trace.applicationStatus}.`,
    ...trace.compatibility.map((note) => `[compat] ${note}`),
  ];
}

export function explainExtensionPlan(plan: ExtensionPlan): string {
  return explainRoutingTrace(plan.trace).join('\n');
}

/** Prompt directive for explicit command execution or an unavailable explicit skill. */
export function renderSkillRoutingDirective(decision: SkillRoutingDecision): string {
  const missing = decision.explicitReferences.filter((ref) => ref.status === 'not-found').map((ref) => ref.raw).join(', ');
  if (decision.commandExecution.detected) {
    return [
      '## Explicit skill command',
      `The user requested command execution: ${decision.commandExecution.command ?? 'skills CLI command'}.`,
      'Execute this exact command with run_terminal_command when the tool is available; do not substitute a local or similarly described skill.',
      'If the command installs or generates a skill, process its output and resolve the requested skill from its actual source. Never invent external integration details that the command did not return.',
      ...(missing ? [`The named skill(s) ${missing} are not available locally; do not claim they were installed unless the command succeeded.`] : []),
    ].join('\n');
  }
  const unresolved = decision.explicitReferences.some((ref) => ref.status === 'not-found')
    && !decision.selected.some((item) => item.invocation === 'explicit');
  if (unresolved) {
    return [
      '## Explicit skill unavailable',
      `The user explicitly requested skill(s): ${missing}. No local skill with that identity is available.`,
      'Do not substitute a different skill. Report that the requested skill is not available and state what the user would need to provide or install.',
    ].join('\n');
  }
  return '';
}

/** Prompt directive for missing design systems and explicit project-design overrides. */
export function renderDesignRoutingDirective(decision: DesignRoutingDecision): string {
  if (decision.intent === 'explicit_not_found') {
    return [
      '## Requested design system not found',
      decision.selectionReason,
      'Do not substitute a different design system. Tell the user which system was requested, that it is not available, and ask how to proceed.',
    ].join('\n');
  }
  if (decision.projectOverride) {
    return [
      '## Design system override',
      `The user explicitly requested ${decision.projectOverride.requestedId}, which overrides the project design ${decision.projectOverride.overriddenId}.`,
      `Apply the requested system in ${decision.applicationMode ?? 'adapt'} mode. Identify where it conflicts with existing tokens or components and adapt the visual language without silently reverting to the project design.`,
    ].join('\n');
  }
  return '';
}
