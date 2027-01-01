// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadServerDesignSystem, resolveServerDesignContext, validateDesignRunContext } from '../design-systems/server-repository';
import { listServerDesignSystems } from '../design-systems/server-repository';
import { resolveDesignRoute } from '../design-systems/router';
import { extractDesignKnowledge } from '../design-systems/knowledge';
import { compileDesignConstraints, renderDesignConstraintsBlock } from '../design-systems/constraints';
import {
  collectWrittenUiArtifacts,
  isUiArtifactPath,
  renderDesignVerificationNudge,
  verifyDesignArtifacts,
} from '../design-systems/verify';
import {
  clearDesignOutcomes,
  createDesignOutcomeRecord,
  loadDesignOutcomes,
  pickLearnedDefault,
  recordDesignOutcome,
  summarizeDesignOutcomes,
} from '../design-systems/outcomes';
import {
  getProjectDesignSelection,
  getTaskDesignExclusions,
  markDesignSelectionVerification,
  rememberDesignSelection,
  setTaskDesignExclusions,
} from '../design-systems/session-repo';
import {
  evaluateRenderedSnapshot,
  prepareHtmlForRender,
  verifyDesignArtifactsWithRender,
  type RenderedSnapshot,
} from '../design-systems/render';
import { FileDesignOutcomeStore } from '../server/design-outcomes-store';
import { DEFAULT_DESIGN_SYSTEM_SETTINGS, type DesignOutcomeAggregate, type DesignOutcomeRecord } from '../types/design-systems';

const linear = loadServerDesignSystem('linear-app')!;
const catalog = listServerDesignSystems().summaries;

function record(overrides: Partial<DesignOutcomeRecord> = {}): DesignOutcomeRecord {
  return {
    at: 1,
    designSystemIds: ['linear-app'],
    contentHashes: [linear.contentHash],
    intent: 'generic_design_task',
    surface: 'landing',
    verdict: 'pass',
    totalFindings: 0,
    findingsByCheck: {},
    ...overrides,
  };
}

describe('design knowledge extraction', () => {
  it('extracts palette, typography, responsive and anti-pattern knowledge from Linear', () => {
    const knowledge = extractDesignKnowledge(linear);
    expect(knowledge.palette).toContain('#5e6ad2');
    expect(knowledge.forbiddenColors).toContain('#000000');
    expect(knowledge.forbiddenPatterns.some((pattern) => /pill-round/i.test(pattern))).toBe(true);
    expect(knowledge.fonts).toContain('Linear Display');
    expect(knowledge.breakpoints).toContain('768px');
    expect(knowledge.typeSizes.length).toBeGreaterThan(0);
  });

  it('keeps missing knowledge empty instead of inventing values', () => {
    const empty = extractDesignKnowledge({
      ...linear,
      sections: [{ id: 'overview', title: 'Overview', headingPath: ['Overview'], role: 'overview', estimatedTokens: 1, content: 'A calm product interface.' }],
      sectionOutline: [],
    });
    expect(empty.palette).toEqual([]);
    expect(empty.fonts).toEqual([]);
    expect(empty.forbiddenPatterns).toEqual([]);
    expect(empty.breakpoints).toEqual([]);
  });
});

describe('design constraints', () => {
  it('compiles concrete constraints and renders them into the context block', () => {
    const resolved = resolveServerDesignContext('Make this look exactly like Linear');
    const constraints = resolved.context.constraints;
    expect(constraints).not.toBeNull();
    expect(constraints!.palette).toContain('#5e6ad2');
    expect(constraints!.forbiddenColors).toContain('#000000');
    expect(constraints!.requireResponsive).toBe(true);
    expect(constraints!.requireReducedMotion).toBe(true);
    expect(constraints!.requireFocusVisible).toBe(true);

    expect(resolved.context.block).toContain('<implementation_constraints verified="true">');
    expect(resolved.context.block).toContain('Palette: use these colour values');
    expect(resolved.context.block).toContain('#5e6ad2');
    expect(resolved.context.block).toContain('Forbidden colours');
    expect(resolved.context.tokenEstimate).toBeGreaterThan(constraints!.palette.length > 0 ? 0 : 0);
  });

  it('renders nothing for a non-design task', () => {
    const resolved = resolveServerDesignContext('Fix the failing Postgres migration');
    expect(resolved.context.constraints).toBeNull();
    expect(resolved.context.block).toBe('');
  });

  it('a generic design task stays unconstrained without a default or learned evidence', () => {
    const constraints = compileDesignConstraints(
      resolveDesignRoute('Build a landing page', catalog, { settings: DEFAULT_DESIGN_SYSTEM_SETTINGS }),
      [],
    );
    expect(constraints).toBeNull();
  });

  it('constraint block is bounded and names hard rules', () => {
    const resolved = resolveServerDesignContext('Make this look exactly like Linear');
    const block = renderDesignConstraintsBlock(resolved.context.constraints!);
    expect(block.length).toBeLessThan(4000);
    expect(block).toContain('prefers-reduced-motion');
    expect(block).toContain('focus-visible');
    expect(block).toContain('alt text');
  });
});

describe('developer control: per-task exclusion and learned defaults', () => {
  it('excludes a design system for one task only', () => {
    const result = resolveDesignRoute('Make this look exactly like Linear', catalog, {
      settings: DEFAULT_DESIGN_SYSTEM_SETTINGS,
      excludeIds: ['linear-app'],
    });
    expect(result.selected).toEqual([]);
    expect(result.needsClarification).toBe(true);
    expect(result.excluded).toContainEqual({ designSystemId: 'linear-app', reason: 'excluded_for_task' });
    expect(result.stats.catalogSize).toBe(catalog.length);
  });

  it('task exclusion beats a pinned default', () => {
    const result = resolveDesignRoute('Build a SaaS landing page', catalog, {
      settings: { ...DEFAULT_DESIGN_SYSTEM_SETTINGS, pinnedId: 'linear-app' },
      excludeIds: ['linear-app'],
    });
    expect(result.selected).toEqual([]);
    expect(result.explanation).toContain('excluded for this task');
  });

  it('stores palette and verification state on the conversation selection', () => {
    localStorage.clear();
    rememberDesignSelection('conv-cue', {
      id: 'linear-app',
      contentHash: 'h1',
      name: 'Linear',
      intent: 'explicit_exact',
      palette: ['#5e6ad2', 'not-a-colour'],
      constraintSummary: 'Linear: 12 palette values.',
    });
    markDesignSelectionVerification('conv-cue', { verdict: 'needs_changes', findings: 2, summary: '2 issues.' });
    const stored = getProjectDesignSelection('conv-cue');
    expect(stored?.palette).toEqual(['#5e6ad2']);
    expect(stored?.constraintSummary).toBe('Linear: 12 palette values.');
    expect(stored?.verification).toEqual({ verdict: 'needs_changes', findings: 2, summary: '2 issues.' });
  });

  it('stores task exclusions per conversation', () => {
    localStorage.clear();
    setTaskDesignExclusions('conv-a', ['linear-app', 'linear-app', '']);
    expect(getTaskDesignExclusions('conv-a')).toEqual(['linear-app']);
    expect(getTaskDesignExclusions('conv-b')).toEqual([]);
    setTaskDesignExclusions('conv-a', []);
    expect(getTaskDesignExclusions('conv-a')).toEqual([]);
  });

  it('uses a learned default only with enough verified samples on the current document hash', () => {
    const good: DesignOutcomeAggregate = {
      designSystemId: 'linear-app',
      latestContentHash: linear.contentHash,
      runs: 4,
      passed: 4,
      successRate: 1,
      smoothedRate: 0.833,
      totalFindings: 0,
      findingsByCheck: {},
      lastAt: 10,
    };
    const picked = resolveDesignRoute('Build a SaaS landing page', catalog, {
      settings: DEFAULT_DESIGN_SYSTEM_SETTINGS,
      learnedOutcomes: [good],
    });
    expect(picked.selected[0]?.designSystemId).toBe('linear-app');
    expect(picked.selected[0]?.reasonCodes).toContain('learned_outcome');

    const tooFew = resolveDesignRoute('Build a SaaS landing page', catalog, {
      settings: DEFAULT_DESIGN_SYSTEM_SETTINGS,
      learnedOutcomes: [{ ...good, runs: 2, passed: 2, successRate: 1 }],
    });
    expect(tooFew.selected).toEqual([]);

    const lowRate = resolveDesignRoute('Build a SaaS landing page', catalog, {
      settings: DEFAULT_DESIGN_SYSTEM_SETTINGS,
      learnedOutcomes: [{ ...good, runs: 5, passed: 2, successRate: 0.4 }],
    });
    expect(lowRate.selected).toEqual([]);

    const stale = resolveDesignRoute('Build a SaaS landing page', catalog, {
      settings: DEFAULT_DESIGN_SYSTEM_SETTINGS,
      learnedOutcomes: [{ ...good, latestContentHash: 'deadbeef' }],
    });
    expect(stale.selected).toEqual([]);
  });

  it('explicit pin or project default outranks learned evidence', () => {
    const good: DesignOutcomeAggregate = {
      designSystemId: 'linear-app',
      latestContentHash: linear.contentHash,
      runs: 6,
      passed: 6,
      successRate: 1,
      smoothedRate: 0.875,
      totalFindings: 0,
      findingsByCheck: {},
      lastAt: 10,
    };
    const pinned = resolveDesignRoute('Build a SaaS landing page', catalog, {
      settings: { ...DEFAULT_DESIGN_SYSTEM_SETTINGS, pinnedId: 'vercel' },
      learnedOutcomes: [good],
    });
    expect(pinned.selected[0]?.designSystemId).toBe('vercel');
    expect(pinned.selected[0]?.reasonCodes).toContain('user_pinned');
  });

  it('never picks a disabled system as a learned default', () => {
    const good: DesignOutcomeAggregate = {
      designSystemId: 'linear-app',
      latestContentHash: linear.contentHash,
      runs: 6,
      passed: 6,
      successRate: 1,
      smoothedRate: 0.875,
      totalFindings: 0,
      findingsByCheck: {},
      lastAt: 10,
    };
    expect(pickLearnedDefault([good], catalog, () => false)).toBeNull();
  });
});

describe('design-aware verification', () => {
  const constraints = resolveServerDesignContext('Make this look exactly like Linear').context.constraints!;

  it('passes a compliant artifact', () => {
    const [surface, ink, accent, hover, focus] = constraints.palette;
    expect(surface && ink && accent).toBeTruthy();
    const html = [
      '<style>',
      `.card { background: ${surface}; color: ${ink}; }`,
      `button { background: ${accent}; }`,
      `button:hover { background: ${hover ?? accent}; }`,
      `button:focus-visible { outline: 2px solid ${focus ?? accent}; }`,
      '@media (max-width: 768px) { .card { padding: 16px; } }',
      '@media (prefers-reduced-motion: reduce) { .card { transition: none; } }',
      '</style>',
      '<section class="card"><img src="shot.png" alt="Product screenshot"><button type="button">Get started</button></section>',
      '<style>.card { transition: opacity 150ms ease; }</style>',
    ].join('\n');
    const report = verifyDesignArtifacts({ constraints, artifacts: [{ path: 'index.html', content: html }] });
    expect(report.findings).toEqual([]);
    expect(report.verdict).toBe('pass');
    expect(report.checkedFiles).toEqual(['index.html']);
  });

  it('reports forbidden colour, drift, missing responsiveness, motion fallback, focus states and alt text', () => {
    const html = [
      '<style>.hero { background: #000000; color: #123456; }</style>',
      '<div class="hero"><img src="hero.png"><button style="transition: all 200ms">Buy</button></div>',
    ].join('\n');
    const report = verifyDesignArtifacts({ constraints, artifacts: [{ path: 'src/Hero.tsx', content: html }] });
    expect(report.verdict).toBe('needs_changes');
    const checks = new Set(report.findings.map((item) => item.check));
    expect(checks.has('forbidden-color')).toBe(true);
    expect(checks.has('palette-drift')).toBe(true);
    expect(checks.has('responsive-missing')).toBe(true);
    expect(checks.has('reduced-motion-missing')).toBe(true);
    expect(checks.has('focus-style-missing')).toBe(true);
    expect(checks.has('interaction-state-missing')).toBe(true);
    expect(checks.has('img-alt-missing')).toBe(true);
    expect(report.findings.find((item) => item.check === 'forbidden-color')?.severity).toBe('error');
    expect(renderDesignVerificationNudge(report)).toContain('[design verification]');
  });

  it('skips non-UI artifacts and tasks without constraints', () => {
    const html = '<div><img src="a.png"></div>';
    expect(isUiArtifactPath('src/index.html')).toBe(true);
    expect(isUiArtifactPath('src/server/main.ts')).toBe(false);
    const report = verifyDesignArtifacts({
      constraints,
      artifacts: [
        { path: 'src/server/main.ts', content: html },
        { path: 'notes.md', content: '# notes' },
      ],
    });
    expect(report.verdict).toBe('skipped');
    expect(report.findings).toEqual([]);
    expect(verifyDesignArtifacts({ constraints: null, artifacts: [{ path: 'index.html', content: html }] }).verdict).toBe('skipped');
  });

  it('reconstructs final UI files from successful write and edit tool calls', () => {
    const invocations = [
      { call: { toolName: 'write_file', arguments: { path: 'src/App.tsx', content: '<div><button>Save</button></div>' } }, result: { isError: false } },
      { call: { toolName: 'edit_file', arguments: { path: 'src/App.tsx', target: '<button>Save</button>', replacement: '<button aria-label="Save">Save</button>' } }, result: { isError: false } },
      { call: { toolName: 'write_file', arguments: { path: 'src/Broken.tsx', content: '<img src="x">' } }, result: { isError: true } },
      { call: { toolName: 'write_file', arguments: { path: 'src/server/main.ts', content: 'export {}' } }, result: { isError: false } },
    ];
    const artifacts = collectWrittenUiArtifacts(invocations);
    expect(artifacts).toEqual([
      { path: 'src/App.tsx', content: '<div><button aria-label="Save">Save</button></div>' },
    ]);
  });
});

describe('outcome learning', () => {
  it('creates records only for actual verification results', () => {
    const constraints = resolveServerDesignContext('Make this look exactly like Linear').context.constraints!;
    expect(createDesignOutcomeRecord({
      constraints,
      intent: 'explicit_exact',
      surface: 'landing',
      report: { verdict: 'skipped', checkedFiles: [], findings: [], summary: 'none' },
    })).toBeNull();
    const created = createDesignOutcomeRecord({
      constraints,
      intent: 'explicit_exact',
      surface: 'landing',
      report: {
        verdict: 'needs_changes',
        checkedFiles: ['index.html'],
        findings: [{ check: 'forbidden-color', severity: 'error', path: 'index.html', message: 'bad' }],
        summary: '1 issue',
      },
      now: 42,
    });
    expect(created?.verdict).toBe('needs_changes');
    expect(created?.totalFindings).toBe(1);
    expect(created?.findingsByCheck['forbidden-color']).toBe(1);
  });

  it('aggregates outcomes with smoothing and ranks reliable systems higher', () => {
    const summary = summarizeDesignOutcomes([
      record({ at: 1, designSystemIds: ['linear-app'], contentHashes: [linear.contentHash] }),
      record({ at: 2, designSystemIds: ['linear-app'], contentHashes: [linear.contentHash] }),
      record({ at: 3, designSystemIds: ['linear-app'], contentHashes: [linear.contentHash], verdict: 'needs_changes', totalFindings: 2 }),
      record({ at: 4, designSystemIds: ['stripe'], contentHashes: ['h'], verdict: 'needs_changes', totalFindings: 3 }),
      record({ at: 5, designSystemIds: ['stripe'], contentHashes: ['h'], verdict: 'needs_changes', totalFindings: 1 }),
    ]);
    const linearAgg = summary.find((item) => item.designSystemId === 'linear-app')!;
    expect(linearAgg.runs).toBe(3);
    expect(linearAgg.passed).toBe(2);
    expect(linearAgg.successRate).toBe(0.667);
    expect(summary[0].designSystemId).toBe('linear-app');
  });

  it('persists bounded outcomes in browser storage and clears them', () => {
    localStorage.clear();
    recordDesignOutcome(record({ at: 7 }));
    expect(loadDesignOutcomes()).toHaveLength(1);
    expect(loadDesignOutcomes()[0].at).toBe(7);
    clearDesignOutcomes();
    expect(loadDesignOutcomes()).toEqual([]);
  });

  it('persists server outcomes to disk atomically and summarizes them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-design-outcomes-'));
    try {
      const store = new FileDesignOutcomeStore(path.join(dir, 'design-outcomes.json'));
      store.append(record({ at: 11 }));
      store.append(record({ at: 12, verdict: 'needs_changes', totalFindings: 1 }));
      const loaded = store.load();
      expect(loaded).toHaveLength(2);
      expect(loaded[1].verdict).toBe('needs_changes');
      expect(store.summary()[0]).toMatchObject({ designSystemId: 'linear-app', runs: 2, passed: 1 });
      expect(fs.existsSync(path.join(dir, 'design-outcomes.json'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rendered visual verification', () => {
  const constraints = resolveServerDesignContext('Make this look exactly like Linear').context.constraints!;

  function snapshot(overrides: Partial<RenderedSnapshot> = {}): RenderedSnapshot {
    return {
      width: 390,
      scrollWidth: 390,
      clientWidth: 390,
      visible: true,
      text: [{ color: 'rgb(10, 10, 10)', background: 'rgb(255, 255, 255)', fontSizePx: 14, fontWeight: 400, text: 'Readable' }],
      controls: [{ tag: 'button', label: 'Start', width: 120, height: 44 }],
      ...overrides,
    };
  }

  it('flags low contrast, mobile overflow, small tap targets and blank renders from measured snapshots', () => {
    const findings = evaluateRenderedSnapshot({
      path: 'index.html',
      width: 390,
      snapshot: snapshot({
        visible: false,
        scrollWidth: 520,
        text: [{ color: 'rgb(130, 130, 130)', background: 'rgb(255, 255, 255)', fontSizePx: 14, fontWeight: 400, text: 'Faint copy' }],
        controls: [{ tag: 'button', label: 'Go', width: 24, height: 24 }],
      }),
    });
    const checks = new Set(findings.map((item) => item.check));
    expect(checks.has('rendered-contrast')).toBe(true);
    expect(checks.has('rendered-overflow')).toBe(true);
    expect(checks.has('rendered-tap-target')).toBe(true);
    expect(checks.has('rendered-empty')).toBe(true);
  });

  it('passes a compliant rendered snapshot and adds render findings to the report', async () => {
    const html = '<!doctype html><html><body><button>Start</button></body></html>';
    const good = await verifyDesignArtifactsWithRender({
      constraints,
      artifacts: [{ path: 'index.html', content: html }],
      render: async (_doc, width) => snapshot({ width, text: [{ color: 'rgb(10, 10, 10)', background: 'rgb(255, 255, 255)', fontSizePx: 14, fontWeight: 400, text: 'Start' }], controls: [{ tag: 'button', label: 'Start', width: 44, height: 44 }] }),
    });
    expect(good.rendered?.status).toBe('rendered');
    expect(good.rendered?.files).toEqual(['index.html']);
    expect(good.rendered?.widths).toEqual([390, 1280]);

    const bad = await verifyDesignArtifactsWithRender({
      constraints,
      artifacts: [{ path: 'index.html', content: html }],
      render: async (_doc, width) => snapshot({ width, scrollWidth: width === 390 ? 600 : width }),
    });
    expect(bad.verdict).toBe('needs_changes');
    expect(bad.findings.some((item) => item.check === 'rendered-overflow')).toBe(true);
    expect(renderDesignVerificationNudge(bad)).toContain('rendered-overflow');
  });

  it('reports the rendered check as unavailable without a browser renderer', async () => {
    const report = await verifyDesignArtifactsWithRender({
      constraints,
      artifacts: [{ path: 'index.html', content: '<!doctype html><html><body><button>Go</button></body></html>' }],
      render: null,
    });
    expect(report.rendered?.status).toBe('unavailable');
    expect(report.rendered?.note).toContain('No browser renderer');
  });

  it('inlines local stylesheets and strips scripts before rendering', () => {
    const prepared = prepareHtmlForRender(
      'src/index.html',
      '<link rel="stylesheet" href="styles.css"><script>alert(1)</script><div class="x">Hi</div>',
      [
        { path: 'src/styles.css', content: '.x { color: red; }' },
        { path: 'styles.css', content: '.x { color: blue; }' },
      ],
    );
    expect(prepared).toContain('.x { color: red; }');
    expect(prepared).not.toContain('<script');
    expect(prepared).not.toContain('alert(1)');
  });
});

describe('agent loop design enforcement', () => {
  async function runWithDesign(
    uiContent: string,
    render: import('../design-systems/render').DesignHtmlRenderer | null = null,
  ) {
    const { runAgent } = await import('../agent/runner');
    const { DEFAULT_PARAMETERS } = await import('../constants/default-parameters');
    const payloads: string[] = [];
    let turn = 0;
    const controller = new AbortController();
    const constraints = resolveServerDesignContext('Make this look exactly like Linear').context.constraints!;
    const result = await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'build a landing page' }] }],
      tools: [{
        definition: {
          name: 'write_file',
          description: 'write a file',
          parameters: { type: 'object', properties: {} },
          requiresApproval: false,
        },
        execute: async (call) => ({ toolCallId: call.id, output: '{"path":"index.html"}', isError: false }),
      }],
      context: { conversationId: 'design-test', signal: controller.signal, emit: () => undefined },
      maxIterations: 4,
      nativeTools: true,
      design: { constraints, render },
      adapter: {
        providerId: 'openai',
        async validateKey() { return true; },
        async *stream(_key, request) {
          payloads.push(JSON.stringify(request.messages));
          turn += 1;
          if (turn === 1) {
            yield {
              type: 'tool_call' as const,
              toolCall: {
                id: 'w1',
                toolName: 'write_file',
                arguments: { path: 'index.html', content: uiContent },
              },
            };
            yield { type: 'message_end' as const, finishReason: 'tool_calls' as const };
            return;
          }
          yield { type: 'delta_text' as const, content: 'done' };
          yield { type: 'message_end' as const, finishReason: 'stop' as const };
        },
      },
      signal: controller.signal,
      resolveApiKey: async () => 'test-key',
    });
    return { result, payloads };
  }

  it('asks the model once to fix concrete findings on written UI files', async () => {
    const bad = '<div><img src="x"><button style="transition: all 200ms">Buy</button></div>';
    const { result, payloads } = await runWithDesign(bad);
    expect(payloads.length).toBeGreaterThanOrEqual(2);
    expect(payloads.some((payload) => payload.includes('[design verification]'))).toBe(true);
    expect(result.designVerification?.verdict).toBe('needs_changes');
    expect(result.designVerification?.findings.some((item) => item.check === 'img-alt-missing')).toBe(true);
  });

  it('does not nudge when written UI files satisfy the constraints', async () => {
    const good = '<style>@media (max-width: 768px){.card{display:block}} .card button:hover{opacity:.9} .card button:focus-visible{outline:2px solid #5e6ad2}</style><section class="card"><img src="x" alt="Hero"><button style="color:#5e6ad2">Buy</button></section>';
    const { result, payloads } = await runWithDesign(good);
    expect(payloads.length).toBeGreaterThanOrEqual(2);
    expect(payloads.some((payload) => payload.includes('[design verification]'))).toBe(false);
    expect(result.designVerification?.verdict).toBe('pass');
  });

  it('asks the model to fix rendered visual findings even when file checks pass', async () => {
    const goodFiles = '<style>@media (max-width: 768px){.card{display:block}} .card button:hover{opacity:.9} .card button:focus-visible{outline:2px solid #5e6ad2}</style><section class="card"><img src="x" alt="Hero"><button style="color:#5e6ad2">Buy</button></section>';
    const { result, payloads } = await runWithDesign(
      goodFiles,
      async (_doc, width) => ({
        width,
        scrollWidth: width === 390 ? 520 : width,
        clientWidth: width,
        visible: true,
        text: [],
        controls: [{ tag: 'button', label: 'Buy', width: 64, height: 40 }],
      }),
    );
    expect(payloads.some((payload) => payload.includes('[design verification]'))).toBe(true);
    expect(payloads.some((payload) => payload.includes('rendered-overflow'))).toBe(true);
    expect(result.designVerification?.verdict).toBe('needs_changes');
    expect(result.designVerification?.rendered?.status).toBe('rendered');
  });

  it('passes design constraints into native swarm sub-agents and returns written UI artifacts', async () => {
    const { SubAgent } = await import('../swarm/sub-agent');
    const { DEFAULT_PARAMETERS } = await import('../constants/default-parameters');
    const constraints = resolveServerDesignContext('Make this look exactly like Linear').context.constraints!;
    const payloads: string[] = [];
    let requests = 0;
    const adapter = {
      providerId: 'openai' as const,
      async *stream(_key: string, request: unknown) {
        requests += 1;
        payloads.push(JSON.stringify(request));
        if (requests === 1) {
          yield {
            type: 'tool_call' as const,
            toolCall: { id: 'w1', toolName: 'write_file', arguments: { path: 'index.html', content: '<div><img src="hero.png"></div>' } },
          };
          yield { type: 'message_end' as const, finishReason: 'tool_calls' as const };
          return;
        }
        yield { type: 'delta_text' as const, content: 'done' };
        yield { type: 'message_end' as const, finishReason: 'stop' as const };
      },
      async validateKey() { return true; },
    };
    const agent = new SubAgent({
      spec: {
        id: 'agent-1' as never,
        name: 'Builder',
        role: 'builder',
        systemPrompt: 'Build the page.',
        skillId: null,
        toolNames: ['write_file'],
        model: 'gpt-5.2',
        provider: 'openai',
        parameters: { ...DEFAULT_PARAMETERS },
      },
      apiKey: 'test-key',
      taskId: 'task-1' as never,
      parentAgentId: null,
      depth: 0,
      instruction: 'Build index.html',
      spawnHook: async () => ({ ok: false, error: { kind: 'internal', message: 'not used' } }) as never,
      toolHook: async (_agentId, _taskId, call) => ({
        callId: call.id,
        tool: call.tool,
        ok: true,
        summary: '{"path":"index.html"}',
        truncated: false,
        durationMs: 1,
        data: {},
      }),
      maxToolCalls: 3,
      nativeRunner: true,
      adapter: adapter as never,
      design: { constraints },
    });
    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.designArtifacts?.[0]?.path).toBe('index.html');
    expect(payloads.some((payload) => payload.includes('[design verification]'))).toBe(true);
  });
});

describe('server run-context validation', () => {
  it('drops invalid explicit and excluded ids and keeps valid ones', () => {
    const validated = validateDesignRunContext({
      explicitIds: ['linear-app', '../evil', 'bad id', 'vercel'],
      excludeIds: ['stripe', 'x'.repeat(200), 42],
    });
    expect(validated.explicitIds).toEqual(['linear-app', 'vercel']);
    expect(validated.excludeIds).toEqual(['stripe']);
  });

  it('applies validated per-task exclusions to server routing', () => {
    const validated = validateDesignRunContext({ excludeIds: ['linear-app'] });
    const resolved = resolveServerDesignContext('Make this look exactly like Linear', validated);
    expect(resolved.context.route.selected).toEqual([]);
    expect(resolved.context.block).toBe('');
  });
});
