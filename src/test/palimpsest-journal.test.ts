// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { Palimpsest } from '../memory/palimpsest/engine';
import type { ClaimProposal } from '../memory/palimpsest/extract';
import { isLiveAt } from '../memory/palimpsest/recall';
import {
  LlmOutputError,
  parseJson,
  proposeClaims,
  verifyProposals,
  type LlmClient,
  type LlmRequest,
  type WindowEvent,
} from '../memory/palimpsest/llm';
import { activeBeliefs } from '../memory/palimpsest/sleep';
import { createInMemoryRepository } from '../memory/palimpsest/store';

const JAN = '2026-01-10T10:00:00.000Z';
const FEB = '2026-02-10T10:00:00.000Z';
const MAR = '2026-03-10T10:00:00.000Z';
const NOW = '2026-06-01T00:00:00.000Z';

function harness() {
  const now = Date.parse(NOW);
  let counter = 0;
  const repository = createInMemoryRepository();
  const engine = new Palimpsest({
    repository,
    clock: () => now,
    idFactory: () => `id_${++counter}`,
  });
  return { engine, repository, now };
}

async function observe(
  engine: Palimpsest,
  text: string,
  at: string,
  key: string,
  sessionId = 'session_1',
): Promise<string> {
  const result = await engine.observe({
    idempotencyKey: key,
    userId: 'user_1',
    scopeId: 'scope_1',
    sessionId,
    kind: 'message',
    principal: { kind: 'user' },
    occurredAt: at,
    content: { text },
  });
  return result.eventIds[0];
}

function proposal(
  eventId: string,
  object: string,
  options: { predicate?: string; start?: number; end?: number; quote?: string } = {},
): ClaimProposal {
  return {
    subject: { name: 'User', kind: 'person' },
    predicate: options.predicate ?? 'lives_in',
    object: { type: 'string', value: object },
    claimantEventId: eventId,
    evidence: [
      {
        eventId,
        ...(options.start !== undefined ? { start: options.start } : {}),
        ...(options.end !== undefined ? { end: options.end } : {}),
        ...(options.quote !== undefined ? { quote: options.quote } : {}),
      },
    ],
    confidence: 0.9,
  };
}

function extract(engine: Palimpsest, proposals: ClaimProposal[]) {
  return engine.extract({
    userId: 'user_1',
    scopeId: 'scope_1',
    sessionId: 'session_1',
    fromSeq: 1,
    toSeq: 999,
    proposals,
  });
}

describe('day-one break: self-correction inside one message', () => {
  const text = 'I live in Lisbon. Actually, I moved to Berlin.';

  it('resolves both statements by evidence order instead of disputing them', async () => {
    const { engine } = harness();
    const eventId = await observe(engine, text, JAN, 'm1');

    const result = await extract(engine, [
      proposal(eventId, 'Lisbon', { start: 10, end: 16, quote: 'Lisbon' }),
      proposal(eventId, 'Berlin', { start: 39, end: 45, quote: 'Berlin' }),
    ]);
    expect(result.superseded).toBe(1);
    expect(result.disputed).toBe(0);

    const exported = await engine.export('user_1');
    const lisbon = exported.claims.find((claim) => claim.objectText === 'Lisbon');
    const berlin = exported.claims.find((claim) => claim.objectText === 'Berlin');
    expect(berlin?.status).toBe('asserted');
    expect(berlin?.observedOrder).toEqual([1, 39, 1]);
    expect(lisbon?.status).toBe('superseded');

    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'Where do I live?' },
      latency: 'standard',
    });
    expect(pack.rendered).toContain('Berlin');
    expect(pack.rendered).not.toContain('[DISPUTED]');
  });

  it('is invariant to the order the model returns the proposals in', async () => {
    const { engine } = harness();
    const eventId = await observe(engine, text, JAN, 'm1');

    await extract(engine, [
      proposal(eventId, 'Berlin', { start: 39, end: 45, quote: 'Berlin' }),
      proposal(eventId, 'Lisbon', { start: 10, end: 16, quote: 'Lisbon' }),
    ]);

    const exported = await engine.export('user_1');
    const lisbon = exported.claims.find((claim) => claim.objectText === 'Lisbon');
    const berlin = exported.claims.find((claim) => claim.objectText === 'Berlin');
    expect(berlin?.status).toBe('asserted');
    expect(lisbon && isLiveAt(lisbon, NOW)).toBe(false);
  });
});

describe('journal replay', () => {
  it('reproduces claims exactly after a user correction', async () => {
    const { engine } = harness();
    const first = await observe(engine, 'I live in Lisbon.', JAN, 'm1');
    const second = await observe(engine, 'I have moved to Berlin.', MAR, 'm2');

    await extract(engine, [
      proposal(first, 'Lisbon'),
      proposal(second, 'Berlin'),
    ]);

    const berlin = (await engine.export('user_1')).claims.find(
      (claim) => claim.objectText === 'Berlin',
    );
    expect(berlin).toBeDefined();
    await engine.correct('user_1', { op: 'wrong', id: berlin!.id, note: 'I am in Porto' });

    const before = JSON.stringify((await engine.export('user_1')).claims);
    const rebuilt = await engine.rebuild('user_1');
    expect(rebuilt.status).toBe('rebuilt');
    expect(rebuilt.extractions).toBe(1);
    expect(rebuilt.corrections).toBe(1);
    expect(JSON.stringify((await engine.export('user_1')).claims)).toBe(before);
    expect((await engine.audit('user_1')).ok).toBe(true);
  });

  it('fails the journal audit when a recorded decision is altered', async () => {
    const { engine, repository } = harness();
    const eventId = await observe(engine, 'I live in Lisbon.', JAN, 'm1');
    await extract(engine, [proposal(eventId, 'Lisbon')]);

    await repository.write((state) => {
      const entry = state.journal[0];
      if (entry.kind === 'extraction') entry.proposals = [];
    });

    const report = await engine.audit('user_1');
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === 'journal-integrity')?.ok).toBe(false);
  });

  it('scrubs recorded proposals on forget and re-seals the entry', async () => {
    const { engine } = harness();
    const eventId = await observe(engine, 'I live in Lisbon.', JAN, 'm1');
    await extract(engine, [proposal(eventId, 'Lisbon')]);

    const forgotten = await engine.forget('user_1', { by: 'session', sessionId: 'session_1' });
    expect(forgotten.probe.clean).toBe(true);

    const entry = (await engine.export('user_1')).journal[0];
    expect(entry.kind).toBe('extraction');
    if (entry.kind === 'extraction') {
      expect(entry.redacted).toBe(true);
      expect(entry.proposals).toEqual([]);
    }
    expect(
      (await engine.audit('user_1')).checks.find((check) => check.name === 'journal-integrity')?.ok,
    ).toBe(true);
  });
});

describe('sleep cycle', () => {
  it('promotes an audited beliefs build and rolls back by pointer', async () => {
    const { engine, repository } = harness();
    const first = await observe(engine, 'I live in Berlin.', JAN, 'm1');
    const second = await observe(engine, 'I live in Berlin.', FEB, 'm2');
    await extract(engine, [proposal(first, 'Berlin'), proposal(second, 'Berlin')]);

    const firstSleep = await engine.sleep('user_1');
    expect(firstSleep.status).toBe('promoted');
    expect(firstSleep.beliefs).toBe(1);
    expect(firstSleep.views).toBe(1);
    expect(firstSleep.checks.every((check) => check.ok)).toBe(true);

    const firstBuild = firstSleep.beliefsBuildId;
    const initialBeliefs = await repository.read((state) => activeBeliefs(state, 'user_1'));
    expect(initialBeliefs).toHaveLength(1);
    expect(initialBeliefs[0].stage).toBe('established');

    const third = await observe(engine, 'I prefer tea.', FEB, 'm3');
    await extract(engine, [proposal(third, 'tea', { predicate: 'prefers' })]);
    const secondSleep = await engine.sleep('user_1');
    expect(secondSleep.beliefsBuildId).not.toBe(firstBuild);
    expect(secondSleep.diff.added.length).toBeGreaterThan(0);

    const rolled = await engine.rollback('user_1', 'beliefs');
    expect(rolled.ok).toBe(true);
    expect(rolled.activeBuildId).toBe(firstBuild);
    const afterRollback = await repository.read((state) => activeBeliefs(state, 'user_1'));
    expect(afterRollback.map((belief) => belief.statement).join(' ')).not.toContain('tea');
  });

  it('never overwrites a user-edited view', async () => {
    const { engine } = harness();
    const first = await observe(engine, 'I live in Berlin.', JAN, 'm1');
    const second = await observe(engine, 'I live in Berlin.', FEB, 'm2');
    await extract(engine, [proposal(first, 'Berlin'), proposal(second, 'Berlin')]);
    await engine.sleep('user_1');

    await engine.correct('user_1', {
      op: 'edit_view',
      path: 'profile.md',
      newBody: '# Mine\n\nBerlin.',
    });
    await engine.sleep('user_1');

    const view = (await engine.export('user_1')).views.find((candidate) => candidate.path === 'profile.md');
    expect(view?.bodyMarkdown).toBe('# Mine\n\nBerlin.');
    expect(view?.userEdited).toBe(true);
  });
});

describe('LLM boundary', () => {
  const window: WindowEvent[] = [
    {
      id: 'e1',
      seq: 1,
      occurredAt: JAN,
      principal: { kind: 'user' },
      contentText: 'I live in Berlin.',
    },
  ];

  it('parses fenced JSON and attributes the prompt id', async () => {
    const calls: LlmRequest[] = [];
    const client: LlmClient = {
      async complete(request) {
        calls.push(request);
        return `\`\`\`json\n${JSON.stringify([
          {
            subject: { name: 'User', kind: 'person' },
            predicate: 'lives_in',
            object: { type: 'string', value: 'Berlin' },
            claimantEventId: 'e1',
            evidence: [{ eventId: 'e1' }],
          },
        ])}\n\`\`\``;
      },
    };

    const proposed = await proposeClaims(client, window);
    expect(proposed.proposals).toHaveLength(1);
    expect(proposed.promptId).toBe('proposer.v2');
    expect(calls[0].responseFormat).toBe('json');
    expect(calls[0].user).toContain('I live in Berlin.');
  });

  it('sends proposals to the verifier and returns aligned verdicts', async () => {
    const calls: LlmRequest[] = [];
    const client: LlmClient = {
      async complete(request) {
        calls.push(request);
        return '[{"entailed":"yes","attribution_ok":true}]';
      },
    };

    const verified = await verifyProposals(client, window, [proposal('e1', 'Berlin')]);
    expect(verified.verdicts[0].entailed).toBe('yes');
    expect(verified.promptId).toBe('verifier.v2');
    expect(calls[0].user).toContain('lives_in');
  });

  it('rejects output that is not JSON rather than guessing', () => {
    expect(() => parseJson('I think the user lives in Berlin.')).toThrow(LlmOutputError);
  });

  it('repairs minor syntax issues in bracketed JSON payloads without accepting bare prose', () => {
    expect(parseJson('```json\n[{"predicate":"lives_in","object":"Berlin",},]\n```')).toEqual([
      { predicate: 'lives_in', object: 'Berlin' },
    ]);
  });
});
