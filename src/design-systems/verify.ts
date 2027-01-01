/**
 * Deterministic design-aware verification of written UI artifacts.
 *
 * It inspects the actual file contents the agent produced, not its claims.
 * Checks are intentionally conservative and explainable: each finding names
 * the file, the rule, and the evidence a person or model can act on.
 */

import type {
  DesignArtifact,
  DesignConstraintSet,
  DesignFinding,
  DesignFindingSeverity,
  DesignVerificationCheckId,
  DesignVerificationReport,
} from '../types/design-systems';
import { normalizeHex } from './knowledge';

const UI_FILE = /\.(html?|css|scss|less|tsx|jsx|vue|svelte)$/i;
const MARKUP_FILE = /\.(html?|tsx|jsx|vue|svelte)$/i;
const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
const LAYOUT_TAG = /<(?:div|section|main|header|footer|nav|aside|article|ul|ol|form|table|h[1-6])\b/i;
const INTERACTIVE_TAG = /<(?:button|a\s|input|select|textarea)\b|role\s*=\s*["']button["']/i;
const RESPONSIVE_MARKER = /@media|@container|\b(?:sm|md|lg|xl|2xl):|clamp\(|minmax\(|auto-fit|auto-fill/i;
const REDUCED_MOTION_MARKER = /prefers-reduced-motion|useReducedMotion|reducedMotion/i;
const MOTION_USAGE = /\b(?:transition|animation|animate-|motion\.|@keyframes)\b/i;
const FOCUS_MARKER = /:focus|focus:|focus-visible|focusVisible|FocusRing/i;
const INTERACTION_STATE_MARKER = /:hover|hover:|:focus|focus:|:active|active:|focus-visible/i;
const IMG_WITHOUT_ALT = /<img\b(?![^>]*\balt\s*=)[^>]*>/i;

export function isUiArtifactPath(filePath: string): boolean {
  return UI_FILE.test(filePath);
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/^sandbox\//, '').trim();
}

function finding(
  check: DesignVerificationCheckId,
  severity: DesignFindingSeverity,
  path: string,
  message: string,
  evidence?: string,
): DesignFinding {
  return { check, severity, path, message, ...(evidence ? { evidence } : {}) };
}

function collectFileFindings(
  file: DesignArtifact,
  constraints: DesignConstraintSet,
  push: (item: DesignFinding) => void,
): void {
  const content = file.content;
  const path = normalizePath(file.path);
  const allowed = new Set(constraints.palette.map(normalizeHex));
  const forbidden = new Set(constraints.forbiddenColors.map(normalizeHex));
  const hasPalette = allowed.size >= 2;
  const seenColors = new Set<string>();

  for (const match of content.matchAll(HEX_RE)) {
    const hex = normalizeHex(match[0]);
    if (seenColors.has(hex)) continue;
    seenColors.add(hex);
    if (forbidden.has(hex)) {
      push(finding('forbidden-color', 'error', path, `Uses forbidden colour ${hex}.`, hex));
    } else if (hasPalette && !allowed.has(hex)) {
      push(finding('palette-drift', 'warning', path, `Hardcoded colour ${hex} is not in the selected design palette.`, hex));
    }
  }

  const interactive = INTERACTIVE_TAG.test(content);
  if (constraints.requireFocusVisible && interactive && !FOCUS_MARKER.test(content)) {
    push(finding('focus-style-missing', 'warning', path, 'Interactive elements have no focus or focus-visible style.'));
  }
  if (interactive && !INTERACTION_STATE_MARKER.test(content)) {
    push(finding('interaction-state-missing', 'warning', path, 'Interactive elements have no hover, focus or active state.'));
  }
  if (constraints.requireAltText && IMG_WITHOUT_ALT.test(content)) {
    push(finding('img-alt-missing', 'error', path, 'An <img> element has no alt attribute.'));
  }
  if (constraints.requireReducedMotion && MOTION_USAGE.test(content) && !REDUCED_MOTION_MARKER.test(content)) {
    push(finding('reduced-motion-missing', 'warning', path, 'Uses transitions or animation without a prefers-reduced-motion fallback.'));
  }
  if (constraints.requireResponsive && MARKUP_FILE.test(path) && LAYOUT_TAG.test(content) && !RESPONSIVE_MARKER.test(content)) {
    push(finding('responsive-missing', 'warning', path, 'Layout markup has no responsive rules or utilities.'));
  }
}

const MAX_FINDINGS_PER_CHECK = 6;

export function verifyDesignArtifacts(input: {
  constraints: DesignConstraintSet | null;
  artifacts: readonly DesignArtifact[];
}): DesignVerificationReport {
  const { constraints } = input;
  const artifacts = input.artifacts
    .filter((artifact) => isUiArtifactPath(artifact.path) && artifact.content.trim().length > 0)
    .map((artifact) => ({ path: normalizePath(artifact.path), content: artifact.content }));
  if (!constraints || artifacts.length === 0) {
    return {
      verdict: 'skipped',
      checkedFiles: artifacts.map((artifact) => artifact.path),
      findings: [],
      summary: !constraints ? 'No design constraints are active.' : 'No UI artifacts were written.',
    };
  }

  const all: DesignFinding[] = [];
  for (const artifact of artifacts) {
    collectFileFindings(artifact, constraints, (item) => all.push(item));
  }
  const counts = new Map<DesignVerificationCheckId, number>();
  const findings: DesignFinding[] = [];
  for (const item of all) {
    const count = counts.get(item.check) ?? 0;
    if (count >= MAX_FINDINGS_PER_CHECK) continue;
    counts.set(item.check, count + 1);
    findings.push(item);
  }
  const errors = findings.filter((item) => item.severity === 'error').length;
  const verdict: DesignVerificationReport['verdict'] = findings.length > 0 ? 'needs_changes' : 'pass';
  const summary = findings.length === 0
    ? `Design check passed for ${artifacts.length} UI file${artifacts.length === 1 ? '' : 's'}.`
    : `Design check found ${findings.length} issue${findings.length === 1 ? '' : 's'} (${errors} error${errors === 1 ? '' : 's'}) in ${artifacts.length} UI file${artifacts.length === 1 ? '' : 's'}.`;
  return {
    verdict,
    checkedFiles: artifacts.map((artifact) => artifact.path),
    findings,
    summary,
  };
}

export function renderDesignVerificationNudge(report: DesignVerificationReport): string {
  const items = report.findings.slice(0, 10).map((item) => `- [${item.check}] ${item.path}: ${item.message}`);
  return [
    '[design verification] The written UI does not yet meet the selected design constraints. Fix these issues, then answer:',
    ...items,
    '',
    'Use the palette, spacing, typography and interaction rules from the design constraints. Do not claim the interface follows the design system until these findings are resolved.',
  ].join('\n');
}

export interface ArtifactInvocation {
  call: { toolName: string; arguments?: Record<string, unknown> };
  result: { isError: boolean };
}

interface EditPair {
  target: string;
  replacement: string;
}

function editPairs(args: Record<string, unknown>): EditPair[] {
  const pairs: EditPair[] = [];
  if (Array.isArray(args.edits)) {
    for (const raw of args.edits) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const target = typeof entry.target === 'string' ? entry.target : typeof entry.old_string === 'string' ? entry.old_string : '';
      const replacement = typeof entry.replacement === 'string' ? entry.replacement : typeof entry.new_string === 'string' ? entry.new_string : '';
      if (target) pairs.push({ target, replacement });
    }
  }
  if (typeof args.target === 'string' && typeof args.replacement === 'string') {
    pairs.push({ target: args.target, replacement: args.replacement });
  }
  return pairs;
}

/**
 * Reconstruct the final UI file contents from successful write/edit tool calls.
 * Files created only by shell commands or reads are not visible here.
 */
export function collectWrittenUiArtifacts(invocations: readonly ArtifactInvocation[]): DesignArtifact[] {
  const files = new Map<string, string>();
  for (const invocation of invocations) {
    if (invocation.result.isError) continue;
    const toolName = invocation.call.toolName;
    const args = invocation.call.arguments ?? {};
    const rawPath = typeof args.path === 'string' ? args.path : '';
    if (!rawPath) continue;
    const path = normalizePath(rawPath);
    if (!isUiArtifactPath(path)) continue;
    if (toolName === 'write_file' && typeof args.content === 'string') {
      files.set(path, args.content);
      continue;
    }
    if (toolName === 'edit_file') {
      const current = files.get(path);
      if (current === undefined) continue;
      let next = current;
      let applicable = true;
      for (const pair of editPairs(args)) {
        const occurrences = next.split(pair.target).length - 1;
        if (occurrences !== 1) {
          applicable = false;
          break;
        }
        next = next.replace(pair.target, pair.replacement);
      }
      if (applicable) files.set(path, next);
    }
  }
  return [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => ({ path, content }));
}
