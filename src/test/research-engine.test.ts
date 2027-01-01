import { describe, it, expect } from 'vitest';

import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import { compileResearchContract, reviseContract } from '../research/compiler';
import { EvidenceGraph } from '../research/graph';
import { prioritizeFrontier } from '../research/frontier';
import { detectContradictions, extractAtomicClaims, verifyClaimAgainstPassage } from '../research/evidence';
import type {
  ResearchDocument,
  ResearchModel,
  ResearchPortResult,
  ResearchSearchOptions,
  ResearchToolPort,
} from '../research/types';

const PRICING = 'https://example.com/alpha-pricing';
const PRICING_COPY = 'https://mirror.example.net/alpha-pricing-copy';
const RELIABILITY = 'https://reviews.example.org/alpha-reliability';
const CRITIC = 'https://audit.example.org/alpha-failure-rate';
const LIMITATION = 'https://followup.example.org/alpha-hidden-fees';

const PAGES: Record<string, ResearchDocument> = {
  [PRICING]: page(
    PRICING,
    'Alpha Widget pricing',
    'Alpha Widget pricing is 10 dollars per seat for the standard tier, according to the vendor. The standard tier includes a documented limit of 1000 requests per month for each seat.',
    '2026-09-01T00:00:00Z',
  ),
  [PRICING_COPY]: page(
    PRICING_COPY,
    'Alpha Widget pricing',
    'Alpha Widget pricing is 10 dollars per seat for the standard tier, according to the vendor. The standard tier includes a documented limit of 1000 requests per month for each seat.',
    '2026-09-02T00:00:00Z',
  ),
  [RELIABILITY]: page(
    RELIABILITY,
    'Alpha Widget reliability review',
    'Independent reviews report that the Alpha Widget is reliable, with a documented failure rate of 2 percent in production. The review covered 240 deployments over six months.',
    '2026-08-15T00:00:00Z',
  ),
  [CRITIC]: page(
    CRITIC,
    'Alpha Widget audit',
    'An independent audit found that the Alpha Widget is unreliable, with a documented failure rate of 9 percent in production. The audit examined the same deployments and applied a stricter definition of failure.',
    '2026-09-10T00:00:00Z',
  ),
  [LIMITATION]: page(
    LIMITATION,
    'Alpha Widget pricing follow-up',
    'An independent follow-up found that Alpha Widget pricing is 20 dollars per seat once platform fees are included, which conflicts with the vendor figure of 10 dollars per seat. The follow-up listed the platform fee schedule.',
    '2026-10-01T00:00:00Z',
  ),
};

function page(url: string, title: string, text: string, publishedAt: string): ResearchDocument {
  return {
    url,
    finalUrl: url,
    title,
    domain: new URL(url).hostname,
    publishedAt,
    fetchedAt: 1,
    trust: 'primary',
    text,
    passages: [{ chunkId: 'c_0', text, charRange: [0, text.length] }],
    accessible: true,
  };
}

function hit(url: string) {
  const doc = PAGES[url];
  return {
    title: doc.title,
    url,
    snippet: doc.text.slice(0, 120),
    published: doc.publishedAt,
    trust: doc.trust,
    source: doc.domain,
  };
}

interface FakePortOptions {
  abortOnOpen?: { controller: AbortController };
  onSearch?: () => void;
  failSearch?: boolean;
}

class FakePort implements ResearchToolPort {
  searches: string[] = [];
  opens: string[] = [];
  private readonly abortOnOpen?: { controller: AbortController };
  private readonly onSearch?: () => void;
  private readonly failSearch: boolean;

  constructor(options: FakePortOptions = {}) {
    this.abortOnOpen = options.abortOnOpen;
    this.onSearch = options.onSearch;
    this.failSearch = options.failSearch === true;
  }

  async search(input: ResearchSearchOptions): Promise<ResearchPortResult<{ query: string; hits: ReturnType<typeof hit>[]; warnings: string[] }>> {
    this.searches.push(...input.queries);
    this.onSearch?.();
    if (this.failSearch) {
      return { ok: false, code: 'network', message: 'Search provider unavailable.', warnings: [] };
    }
    const urls = new Set<string>();
    for (const query of input.queries) {
      const text = query.toLowerCase();
      if (/pricing|cost|dollars/.test(text)) {
        urls.add(PRICING);
        urls.add(PRICING_COPY);
      }
      if (/reliab|critic|refut|limitation|failure/.test(text)) {
        urls.add(RELIABILITY);
        urls.add(CRITIC);
      }
      if (/refut|qualif|critic|limitation|follow/.test(text)) urls.add(LIMITATION);
      if (/audit|independent|primary|report/.test(text) && urls.size === 0) {
        urls.add(PRICING);
        urls.add(RELIABILITY);
      }
    }
    return {
      ok: true,
      value: { query: input.queries.join(' · '), hits: [...urls].map(hit), warnings: [] },
      warnings: [],
    };
  }

  async open(input: { url?: string; handle?: string }): Promise<ResearchPortResult<ResearchDocument>> {
    const url = input.url ?? input.handle ?? '';
    this.opens.push(url);
    const doc = PAGES[url];
    if (this.abortOnOpen) {
      this.abortOnOpen.controller.abort();
      this.abortOnOpen.controller = new AbortController();
    }
    if (!doc) {
      return { ok: false, code: 'not_found', message: `no fixture for ${url}`, warnings: [] };
    }
    return { ok: true, value: doc, warnings: [] };
  }
}

function makeEngine(port: ResearchToolPort, store = new MemoryResearchRunStore()) {
  return { engine: new ResearchEngine({ tools: port, store, now: () => Date.parse('2026-11-07T12:00:00Z') }), store };
}

describe('research compiler', () => {
  it('compiles a broad objective into independent questions with policy and budget', async () => {
    const { contract } = await compileResearchContract({
      objective: 'Research the current state of open-source AI coding agents',
      profile: 'deep',
      now: () => Date.parse('2026-11-07T00:00:00Z'),
    });

    expect(contract.executionProfile).toBe('deep');
    expect(contract.subQuestions.length).toBeGreaterThanOrEqual(4);
    expect(contract.scope.temporalBoundary).toBeTruthy();
    expect(contract.budget.maxOpens).toBeGreaterThan(10);
    expect(contract.completionCriteria.map((criterion) => criterion.kind)).toContain('adversarial');
    expect(contract.verificationRequirements.map((requirement) => requirement.kind)).toContain('independent_corroboration');
    expect(contract.subQuestions.some((question) => /contradict|undermine/i.test(question.question))).toBe(true);
  });

  it('accepts a validated model refinement without letting it change policy', async () => {
    const model: ResearchModel = {
      async complete() {
        return JSON.stringify({
          primaryQuestion: 'How do open-source coding agents differ?',
          subQuestions: [
            { question: 'Which open-source coding agent projects are actively maintained?', importance: 0.9, evidence: ['release history'] },
            { question: 'How do their tool-execution models differ?', importance: 0.8, evidence: ['architecture docs'] },
          ],
          temporalBoundary: 'As of 2026',
          sourceRequirements: [{ kind: 'technical', minimum: 2 }],
        });
      },
    };
    const { contract } = await compileResearchContract({
      objective: 'Research the current state of open-source AI coding agents',
      profile: 'deep',
      model,
    });
    expect(contract.primaryQuestion).toBe('How do open-source coding agents differ?');
    expect(contract.subQuestions[0].question).toContain('actively maintained');
    expect(contract.executionProfile).toBe('deep');
    expect(contract.budget).toEqual((await compileResearchContract({
      objective: 'Research the current state of open-source AI coding agents',
      profile: 'deep',
    })).contract.budget);
  });

  it('keeps question ids stable across a plan revision', async () => {
    const { contract } = await compileResearchContract({
      objective: 'Compare two static site generators',
      profile: 'normal',
      questions: ['How fast is generator A?', 'How fast is generator B?'],
    });
    const revised = reviseContract(contract, ['How fast is generator A?', 'What plugins exist for generator A?'], 'focus on build time');
    expect(revised.subQuestions[0].id).toBe(contract.subQuestions[0].id);
    expect(revised.version).toBe(contract.version + 1);
    expect(revised.scope.included.join(' ')).toContain('focus on build time');
  });
});

describe('evidence analysis', () => {
  it('extracts exact spans and rejects a tampered citation', async () => {
    const doc = PAGES[PRICING];
    const candidates = extractAtomicClaims(doc.text);
    expect(candidates.length).toBeGreaterThan(0);
    const first = candidates[0];
    expect(doc.text.slice(first.charRange[0], first.charRange[1])).toContain('Alpha Widget pricing');

    const claim = {
      id: 'clm_test',
      statement: first.statement,
      questionId: 'q1',
      sourceId: 'src_test',
      passageId: 'psg_test',
      charRange: first.charRange,
      status: 'proposed' as const,
      supportingEvidenceIds: [],
      contradictingEvidenceIds: [],
      qualifyingEvidenceIds: [],
      qualifications: [],
      corroboratedBySourceIds: [],
      confidence: 0,
      critical: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const source = {
      id: 'src_test',
      url: PRICING,
      canonicalUrl: PRICING,
      domain: 'example.com',
      title: doc.title,
      category: 'primary' as const,
      trust: 'primary' as const,
      fetchedAt: 1,
      accessible: true,
      contentHash: 'hash',
      originKey: PRICING,
      independence: 'independent' as const,
      assessment: [],
      extractionQuality: 0.8,
      selfInterested: false,
    };
    const good = verifyClaimAgainstPassage(claim, doc.text, source, { independentOrigins: 1, timeSensitive: false });
    expect(good.passageSupports).toBe(true);
    expect(good.accessible).toBe(true);

    const tampered = verifyClaimAgainstPassage(claim, doc.text.replace('10 dollars', '90 dollars'), source, {
      independentOrigins: 1,
      timeSensitive: false,
    });
    expect(tampered.passageSupports).toBe(false);
    expect(tampered.issues.length).toBeGreaterThan(0);
  });

  it('treats a reproduced page as one origin, not independent corroboration', async () => {
    const graph = new EvidenceGraph();
    const first = graph.addSource({
      url: PRICING,
      canonicalUrl: PRICING,
      domain: 'example.com',
      title: 'Alpha Widget pricing',
      category: 'primary',
      trust: 'primary',
      fetchedAt: 1,
      accessible: true,
      text: PAGES[PRICING].text,
      extractionQuality: 0.8,
    });
    const copy = graph.addSource({
      url: PRICING_COPY,
      canonicalUrl: PRICING_COPY,
      domain: 'mirror.example.net',
      title: 'Alpha Widget pricing',
      category: 'primary',
      trust: 'primary',
      fetchedAt: 2,
      accessible: true,
      text: PAGES[PRICING_COPY].text,
      extractionQuality: 0.8,
    });
    expect(copy.source.independence).toBe('shared_origin');
    expect(copy.source.originKey).toBe(first.source.originKey);

    const passageId = `${first.source.id}_c_0`;
    graph.addPassage({ id: passageId, sourceId: first.source.id, chunkId: 'c_0', charRange: [0, PAGES[PRICING].text.length], text: PAGES[PRICING].text });
    const claim = graph.addClaim({
      statement: 'Alpha Widget pricing is 10 dollars per seat for the standard tier.',
      questionId: 'q1',
      sourceId: first.source.id,
      passageId,
      charRange: [0, 58],
      critical: true,
    });
    expect(graph.independentOrigins(claim)).toEqual([first.source.originKey]);
  });

  it('detects conflicting numeric claims about the same subject', () => {
    const base = {
      questionId: 'q1',
      passageId: 'p',
      charRange: [0, 10] as [number, number],
      status: 'supported' as const,
      supportingEvidenceIds: [],
      contradictingEvidenceIds: [],
      qualifyingEvidenceIds: [],
      qualifications: [],
      corroboratedBySourceIds: [],
      confidence: 0.5,
      critical: true,
      createdAt: '',
      updatedAt: '',
    };
    const contradictions = detectContradictions([
      {
        ...base,
        id: 'a',
        statement: 'Alpha Widget pricing is 10 dollars per seat for the standard tier.',
        sourceId: 's1',
      },
      {
        ...base,
        id: 'b',
        statement: 'Alpha Widget pricing is 20 dollars per seat once platform fees are included.',
        sourceId: 's2',
      },
    ]);
    expect(contradictions.some((record) => record.kind === 'numeric')).toBe(true);
  });
});

describe('research frontier', () => {
  it('prefers a high-importance unanswered question over an answered one', async () => {
    const { contract } = await compileResearchContract({
      objective: 'Compare two static site generators for a documentation site',
      profile: 'normal',
      questions: ['How fast is generator A?', 'How reliable is generator A?'],
    });
    const graph = new (await import('../research/graph')).InvestigationGraph();
    for (const question of contract.subQuestions) {
      graph.addNode({
        question: question.question,
        objective: contract.objective,
        kind: 'question',
        questionId: question.id,
        importance: question.importance,
        worker: 'web',
      });
    }
    const answeredQuestion = contract.subQuestions[0];
    const context = {
      contract,
      profile: 'normal' as const,
      investigation: graph,
      evidence: {
        sources: [],
        passages: [],
        edges: [],
        contradictions: [],
        claims: [
          {
            id: 'c1',
            statement: 'Generator A builds the documentation site quickly.',
            questionId: answeredQuestion.id,
            sourceId: 's1',
            passageId: 'p1',
            charRange: [0, 10] as [number, number],
            status: 'verified' as const,
            supportingEvidenceIds: [],
            contradictingEvidenceIds: [],
            qualifyingEvidenceIds: [],
            qualifications: [],
            corroboratedBySourceIds: ['s2'],
            confidence: 0.9,
            critical: false,
            createdAt: '',
            updatedAt: '',
          },
        ],
      },
      usage: { searches: 0, opens: 0, investigations: 0 },
      searchesRemaining: 5,
      opensRemaining: 5,
    };
    const scores = prioritizeFrontier(context);
    expect(scores.length).toBe(2);
    expect(scores[0].nodeId).not.toBe('');
    const scoredById = new Map(scores.map((score) => [score.nodeId, score]));
    const answeredNode = graph.all().find((node) => node.questionId === answeredQuestion.id)!;
    const unansweredNode = graph.all().find((node) => node.questionId !== answeredQuestion.id)!;
    expect(scoredById.get(unansweredNode.id)!.total).toBeGreaterThan(scoredById.get(answeredNode.id)!.total);
  });
});

describe('normal research', () => {
  it('runs a real investigation, verifies claims and produces a cited answer', async () => {
    const port = new FakePort();
    const { engine, store } = makeEngine(port);
    const outcome = await engine.start({
      objective: 'What is the pricing and reliability of the Alpha Widget?',
      profile: 'normal',
      questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;
    expect(run.stage).toBe('completed');
    expect(port.searches.length).toBeGreaterThan(0);
    expect(port.opens.length).toBeGreaterThan(0);
    expect(run.evidence.claims.length).toBeGreaterThanOrEqual(2);
    expect(run.evidence.claims.every((claim) => claim.status !== 'proposed')).toBe(true);
    expect(run.dossier).toBeDefined();

    const verified = run.evidence.claims.filter((claim) => claim.status === 'verified' || claim.status === 'supported');
    expect(verified.length).toBeGreaterThan(0);
    for (const claim of verified) {
      const passage = run.evidence.passages.find((item) => item.id === claim.passageId);
      const source = run.evidence.sources.find((item) => item.id === claim.sourceId);
      expect(passage).toBeDefined();
      expect(source).toBeDefined();
      expect(passage!.text).toContain(claim.statement);
    }

    const markdown = outcome.dossier ? (await import('../research/synthesize')).renderDossierMarkdown(outcome.dossier) : '';
    expect(markdown).toContain('## Key findings');
    expect(markdown).toContain('## Sources');
    expect(markdown).toContain('10 dollars');

    const saved = await store.load(run.runId);
    expect(saved?.stage).toBe('completed');
    expect(saved?.dossier?.keyFindings.length).toBeGreaterThan(0);
    expect(saved?.events.some((event) => event.type === 'WORKER_STARTED')).toBe(true);
    expect(saved?.events.some((event) => event.type === 'CLAIM_VERIFIED')).toBe(true);
  });

  it('continues an existing project as a new run, with prior findings as revalidation targets', async () => {
    const port = new FakePort();
    const { engine } = makeEngine(port);
    const first = await engine.start({
      objective: 'What is the pricing and reliability of the Alpha Widget?',
      profile: 'normal',
      questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const continued = await engine.continueProject({
      projectId: first.run.projectId,
      objective: 'What changed since the last investigation?',
    });
    expect(continued.ok).toBe(true);
    if (!continued.ok) return;
    expect(continued.run.projectId).toBe(first.run.projectId);
    expect(continued.run.runId).not.toBe(first.run.runId);
    expect(continued.run.priorRuns.length).toBeGreaterThan(0);
    expect(continued.run.contract.objective).toContain('changed');
    expect(continued.run.stage).toBe('completed');

    const inspected = await engine.inspect(continued.run.runId);
    expect(inspected?.claims.length).toBeGreaterThan(0);
    expect(inspected?.sources.length).toBeGreaterThan(0);
  });

  it('plans without spending search budget, then resumes with the approved plan', async () => {
    const port = new FakePort();
    const { engine } = makeEngine(port);
    const planned = await engine.plan({
      objective: 'What is the pricing and reliability of the Alpha Widget?',
      profile: 'deep',
      questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.run.stage).toBe('awaiting_approval');
    expect(port.searches).toHaveLength(0);

    const resumed = await engine.resume({
      runId: planned.run.runId,
      questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.run.stage).toBe('completed');
    expect(resumed.run.contract.version).toBeGreaterThanOrEqual(planned.run.contract.version);
    expect(port.searches.length).toBeGreaterThan(0);
  });
});

describe('deep research', () => {
  it('detects contradictions, runs an adversarial check and reports unresolved uncertainty', async () => {
    const port = new FakePort();
    const { engine } = makeEngine(port);
    const outcome = await engine.start({
      objective: 'What is the pricing and reliability of the Alpha Widget?',
      profile: 'deep',
      questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;
    expect(run.stage).toBe('completed');
    expect(run.investigation.nodes.length).toBeGreaterThan(2);
    expect(run.challenges.length).toBeGreaterThan(0);
    expect(run.challenges.every((challenge) => challenge.status !== 'open')).toBe(true);
    expect(run.evidence.contradictions.length).toBeGreaterThan(0);
    expect(run.evidence.sources.some((source) => source.independence === 'shared_origin')).toBe(true);
    expect(run.dossier).toBeDefined();
    expect(run.dossier!.contradictions.length).toBeGreaterThan(0);
    expect(run.dossier!.executiveSummary).toContain('independent origin');
    expect(run.completion).toBeDefined();

    const adversarial = run.events.filter((event) => event.type === 'ADVERSARIAL_CHALLENGE');
    expect(adversarial.length).toBeGreaterThan(0);
    expect(run.events.some((event) => event.type === 'CONFLICT_DETECTED')).toBe(true);
    expect(run.events.some((event) => event.type === 'REPORT_GENERATED')).toBe(true);
  });

  it('pauses on an interrupted run, preserves the dossier, and resumes without repeating completed work', async () => {
    const controller = new AbortController();
    const port = new FakePort({ abortOnOpen: { controller } });
    const { engine, store } = makeEngine(port);

    const first = await engine.start(
      {
        objective: 'What is the pricing and reliability of the Alpha Widget?',
        profile: 'normal',
        questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
      },
      { signal: controller.signal },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.run.stage).toBe('paused');
    expect(first.run.dossier).toBeDefined();
    const saved = await store.load(first.run.runId);
    expect(saved?.stage).toBe('paused');
    const openedBefore = port.opens.length;
    const claimsBefore = first.run.evidence.claims.length;

    const resumed = await engine.resume({ runId: first.run.runId });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.run.stage).toBe('completed');
    expect(resumed.run.evidence.claims.length).toBeGreaterThanOrEqual(claimsBefore);
    expect(port.opens.length).toBeGreaterThan(openedBefore);
    expect(resumed.run.evidence.sources.length).toBeGreaterThan(0);
  });
});

describe('research failure handling', () => {
  it('never pretends a failed search investigation completed', async () => {
    const port = new FakePort({ failSearch: true });
    const { engine } = makeEngine(port);

    const outcome = await engine.start({
      objective: 'What is the pricing and reliability of the Alpha Widget?',
      profile: 'normal',
      questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
    });

    expect(port.searches.length).toBeGreaterThan(0);
    if (outcome.ok) {
      expect(outcome.run.stage).not.toBe('completed');
      expect(outcome.run.completion?.complete).not.toBe(true);
      expect(outcome.run.dossier?.metrics.sourcesOpened ?? 0).toBe(0);
    } else {
      expect(outcome.error.toLowerCase()).toMatch(/search|no usable|failed|investigation/);
      expect(outcome.run?.stage).not.toBe('completed');
    }
  });
});

describe('research quality gates', () => {
  it('keeps the subject noun phrase in search queries instead of a bare acronym', async () => {
    const port = new FakePort();
    const { engine } = makeEngine(port);
    await engine.start({
      objective: 'How do HTTPS certificate transparency logs improve detection of misissued certificates?',
      profile: 'normal',
    });

    expect(port.searches.length).toBeGreaterThan(0);
    expect(port.searches.some((query) => /certificate transparency/.test(query.toLowerCase()))).toBe(true);
    expect(port.searches.some((query) => query.toLowerCase().trim() === 'https')).toBe(false);
  });

  it('never spends search budget repeating a query the run already executed', async () => {
    const port = new FakePort();
    const { engine } = makeEngine(port);
    await engine.start({
      objective: 'What is the pricing and reliability of the Alpha Widget?',
      profile: 'deep',
      questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
    });

    const lowered = port.searches.map((query) => query.toLowerCase());
    expect(lowered.length).toBeGreaterThan(0);
    expect(new Set(lowered).size).toBe(lowered.length);
  });

  it('rejects extraction residue from becoming evidence', () => {
    const residue = [
      '0|website=[[GitHub]]|access-date=1 June 2022}}</ref>"},"latest release version":{"wt":"{{wikidata|property|reference|edit|P348}}',
      'Console logs and network request monitoring [[ 15 ]](https://en.wikipedia.org/wiki/HTTP) is available.',
    ];
    for (const text of residue) expect(extractAtomicClaims(text)).toHaveLength(0);
    expect(
      extractAtomicClaims('Certificate transparency logs provide a public record of every issued certificate.'),
    ).toHaveLength(1);
  });
});

describe('claim span integrity', () => {
  it('does not quote mid-token sentence fragments as claims', () => {
    const pageText =
      'X.509 certificates were the well known "which directory" problem in early PKI deployments. An X.509 certificate binds an identity to a public key using a digital signature.';
    const claims = extractAtomicClaims(pageText);

    expect(claims).toHaveLength(2);
    expect(claims[0].statement).toContain('X.509 certificates were');
    for (const claim of claims) {
      expect(pageText.slice(claim.charRange[0], claim.charRange[1])).toBe(claim.statement);
      expect(claim.statement.startsWith('509')).toBe(false);
    }
  });
});
