/**
 * Routing benchmark and context-overhead measurement.
 *
 * This measures deterministic behaviour: correct intent, correct selection,
 * route latency and injected-token overhead. It does not score subjective
 * visual quality; that needs blinded human review.
 */
import { listServerDesignSystems, loadServerDesignSystem } from '../src/design-systems/server-repository';
import { resolveDesignRoute } from '../src/design-systems/router';
import { buildDesignSystemContext } from '../src/design-systems/context';
import { DEFAULT_DESIGN_SYSTEM_SETTINGS } from '../src/types/design-systems';

interface Fixture {
  task: string;
  intent: string;
  expectIds: string[];
}

const FIXTURES: Fixture[] = [
  { task: 'Build a SaaS landing page', intent: 'generic_design_task', expectIds: [] },
  { task: 'Create a clean analytics dashboard', intent: 'generic_design_task', expectIds: [] },
  { task: 'Make this look exactly like Linear', intent: 'explicit_exact', expectIds: ['linear-app'] },
  { task: "Take inspiration from Vercel's design language", intent: 'explicit_inspired', expectIds: ['vercel'] },
  { task: 'Linear is our issue tracker API', intent: 'explicit_reference', expectIds: [] },
  { task: 'Make it less like Stripe', intent: 'anti_target', expectIds: [] },
  { task: 'Build a page for a company called Linear Labs', intent: 'explicit_reference', expectIds: [] },
  { task: 'Use Apple typography but keep our current colour system', intent: 'explicit_exact', expectIds: ['apple'] },
  { task: 'Combine Linear and Vercel styles', intent: 'explicit_exact', expectIds: ['linear-app', 'vercel'] },
  { task: 'Fix this SQL query', intent: 'none', expectIds: [] },
  { task: 'Do not use any of the bundled brand systems', intent: 'none', expectIds: [] },
];

const { summaries, errors } = listServerDesignSystems();
const routeTimes: number[] = [];
let passed = 0;
const failures: string[] = [];

for (const fixture of FIXTURES) {
  const started = performance.now();
  const route = resolveDesignRoute(fixture.task, summaries, { settings: DEFAULT_DESIGN_SYSTEM_SETTINGS });
  routeTimes.push(performance.now() - started);
  const ids = route.selected.map((entry) => entry.designSystemId).sort();
  const expected = [...fixture.expectIds].sort();
  const ok = route.intent === fixture.intent && JSON.stringify(ids) === JSON.stringify(expected);
  if (ok) passed += 1;
  else failures.push(`${fixture.task}: intent=${route.intent} ids=${ids.join(',') || '-'} expected=${fixture.intent}/${expected.join(',') || '-'}`);
}

const p95 = routeTimes.slice().sort((a, b) => a - b)[Math.max(0, Math.ceil(routeTimes.length * 0.95) - 1)];
const average = routeTimes.reduce((sum, value) => sum + value, 0) / routeTimes.length;

function tokensFor(ids: string[], budget = 6_000): number {
  const systems = new Map();
  for (const id of ids) {
    const ds = loadServerDesignSystem(id);
    if (ds) systems.set(id, ds);
  }
  const route = resolveDesignRoute('Make this look exactly like Linear', summaries, {
    settings: DEFAULT_DESIGN_SYSTEM_SETTINGS,
    explicitIds: ids,
  });
  return buildDesignSystemContext(route, systems, budget).tokenEstimate;
}

const linear = loadServerDesignSystem('linear-app');
const fullLibraryTokens = summaries.reduce(
  (sum, ds) => sum + ds.sectionOutline.reduce((sectionSum, section) => sectionSum + section.estimatedTokens, 0),
  0,
);

const report = {
  documents: summaries.length,
  discoveryErrors: errors,
  routing: {
    fixtures: FIXTURES.length,
    passed,
    accuracy: Number(((passed / FIXTURES.length) * 100).toFixed(1)),
    failures,
    averageRouteMs: Number(average.toFixed(2)),
    p95RouteMs: Number(p95.toFixed(2)),
  },
  contextOverhead: {
    noDesignSystemTokens: 0,
    correctLinearTargetedTokens: linear ? tokensFor(['linear-app']) : null,
    wrongDesignSystemTokens: tokensFor(['stripe']),
    fullLibraryTokens,
    linearFullDocumentTokens: linear?.sections.reduce((sum, section) => sum + section.estimatedTokens, 0) ?? null,
  },
};

console.log(JSON.stringify(report, null, 2));
if (passed !== FIXTURES.length) process.exit(1);
