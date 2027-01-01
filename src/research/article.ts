/**
 * Research article writer.
 *
 * The dossier is evidence; it is not prose. Rendering it was the whole article,
 * which is why "Research mode" produced a list of claims under template
 * headings. This layer writes the article with the model, but only from the
 * numbered notes in the dossier: the model may phrase and connect, it may not
 * introduce a fact. Every section is citation-checked before it is kept, and a
 * deterministic section is substituted when the model is unavailable or drifts.
 */

import type { DossierFinding, DossierSection, ResearchDossier, ResearchModel } from './types';
import { stripOrphanCitations, verifyCitations, type CitationReport } from './citations';

export interface ArticleWriterDeps {
  model: ResearchModel | null;
  signal?: AbortSignal;
  /** Called with the cumulative markdown after each section, for progressive UI. */
  onSection?: (markdown: string, sectionTitle: string) => void;
  /** Hard cap on model calls for the article; the rest falls back deterministically. */
  maxSections?: number;
}

export interface ArticleResult {
  markdown: string;
  usedModel: boolean;
  warnings: string[];
  citations: CitationReport;
}

interface Note {
  ref: string;
  text: string;
  sources: Array<{ ref: string; title: string; url: string; domain: string }>;
}

function sourceRefs(dossier: ResearchDossier): Map<string, { ref: string; title: string; url: string; domain: string }> {
  const refs = new Map<string, { ref: string; title: string; url: string; domain: string }>();
  dossier.sources.forEach((source, index) => {
    refs.set(source.id, {
      ref: `S${index + 1}`,
      title: source.title,
      url: source.url,
      domain: source.domain,
    });
  });
  return refs;
}

function noteFromFinding(
  finding: DossierFinding,
  refs: Map<string, { ref: string; title: string; url: string; domain: string }>,
): Note {
  const sources = finding.sourceIds
    .map((id) => refs.get(id))
    .filter((source): source is NonNullable<typeof source> => Boolean(source));
  const refsText = sources.map((source) => `[${source.ref}]`).join(' ');
  return {
    ref: finding.claimId,
    text: `${finding.statement} ${refsText} (confidence ${finding.confidence.toFixed(2)}, ${finding.status})`.trim(),
    sources,
  };
}

function notesFor(section: DossierSection, refs: ReturnType<typeof sourceRefs>): Note[] {
  return section.findings.map((finding) => noteFromFinding(finding, refs));
}

function findingLine(finding: DossierFinding): string {
  const sources = finding.sources.map((source) => `[${source.domain}](${source.url})`).join(', ');
  return `- ${finding.statement}${sources ? ` — ${sources}` : ''}`;
}

const VOICE = [
  'You are writing one section of a rigorous, readable research article.',
  'Use ONLY the numbered notes provided. Do not introduce facts, numbers, names or dates that are not in them.',
  'Cite every factual sentence with [S#] using the note citations. If the notes do not support a point, say the evidence is thin instead of filling the gap.',
  'Keep a neutral, analytical voice. No bullet soup: write prose, then at most a short list where it genuinely helps.',
  'Return markdown for this section only, starting with its "## " heading. No preamble, no closing summary of your process.',
].join('\n');

function sectionPrompt(title: string, notes: Note[], targetWords: number, extra: string): string {
  return [
    VOICE,
    `Section: "${title}"`,
    `Target length: about ${targetWords} words.`,
    extra,
    'Notes:',
    ...notes.map((note) => `- (${note.ref}) ${note.text}`),
  ].filter(Boolean).join('\n');
}

function deterministicSection(section: DossierSection): string {
  const lines = [`## ${section.question}`, ''];
  if (section.findings.length === 0) {
    lines.push(`_${section.unresolved ?? 'No evidence was found for this question.'}_`);
    return lines.join('\n');
  }
  const prose = section.findings.slice(0, 4).map((finding) => finding.statement).join(' ');
  lines.push(prose, '');
  lines.push(...section.findings.slice(0, 8).map(findingLine));
  return lines.join('\n');
}

async function ask(
  model: ResearchModel,
  prompt: string,
  signal: AbortSignal | undefined,
  maxTokens: number,
): Promise<string> {
  const text = await model.complete({
    system: 'You write cited research prose. You never invent evidence.',
    prompt,
    maxTokens,
    ...(signal ? { signal } : {}),
  });
  return text.trim();
}

/**
 * Compose the article from a dossier. Sections are emitted in reading order:
 * summary, findings, one section per research question, disagreement, limits.
 */
export async function composeArticleFromDossier(
  dossier: ResearchDossier,
  deps: ArticleWriterDeps,
): Promise<ArticleResult> {
  const refs = sourceRefs(dossier);
  const warningList: string[] = [];
  const validRefs = new Set([...refs.values()].map((source) => source.ref));
  const parts: string[] = [
    `# ${dossier.title}`,
    '',
    `**Profile:** ${dossier.profile === 'deep' ? 'Deep Research' : 'Research'} · **Generated:** ${dossier.generatedAt.slice(0, 10)} · **Sources:** ${dossier.sources.length}`,
    '',
  ];

  let usedModel = false;
  let modelCalls = 0;
  const maxSections = deps.maxSections ?? 7;
  const canCallModel = (): boolean => Boolean(deps.model) && modelCalls < maxSections && !deps.signal?.aborted;

  const emit = (title: string): void => {
    deps.onSection?.(parts.join('\n').trim(), title);
  };

  const write = async (
    title: string,
    prompt: string,
    fallback: string,
    maxTokens: number,
    heading: string,
  ): Promise<void> => {
    let body = '';
    if (canCallModel() && deps.model) {
      modelCalls += 1;
      try {
        body = await ask(deps.model, prompt, deps.signal, maxTokens);
        usedModel = true;
      } catch (error) {
        warningList.push(`Section "${title}" fell back to the dossier: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!body.trim()) {
      body = fallback;
    } else {
      const cleaned = stripOrphanCitations(body, validRefs);
      if (cleaned !== body) warningList.push(`Section "${title}" cited sources that do not exist; those citations were removed.`);
      body = cleaned;
    }
    // The heading is part of the contract; add it if the model omitted it.
    parts.push(body.startsWith('##') ? body : `${heading}\n\n${body}`, '');
    emit(title);
  };

  // Executive summary
  const summaryNotes = dossier.keyFindings.slice(0, 12).map((finding) => noteFromFinding(finding, refs));
  await write(
    'Executive summary',
    sectionPrompt(
      'Executive summary',
      summaryNotes,
      150,
      'State the answer first, then the two or three findings that carry it. Cite as you go.',
    ),
    `## Executive summary\n\n${dossier.executiveSummary}`,
    900,
    '## Executive summary',
  );

  // Key findings
  const keyNotes = dossier.keyFindings.map((finding) => noteFromFinding(finding, refs));
  await write(
    'Key findings',
    sectionPrompt('Key findings', keyNotes, 220, 'Give the findings in descending importance.'),
    `## Key findings\n\n${dossier.keyFindings.map(findingLine).join('\n') || '_No finding met the evidence bar._'}`,
    1_200,
    '## Key findings',
  );

  // Detailed sections, one per research question.
  for (const section of dossier.sections) {
    const notes = notesFor(section, refs);
    await write(
      section.question,
      sectionPrompt(
        section.question,
        notes,
        280,
        'Answer this question directly; include the strongest counter-evidence in the notes.',
      ),
      deterministicSection(section),
      1_600,
      `## ${section.question}`,
    );
  }

  // Disagreements and uncertainty
  if (dossier.contradictions.length > 0 || dossier.alternativeExplanations.length > 0) {
    const contradictionText = dossier.contradictions
      .map((contradiction) => `- ${contradiction.kind}: ${contradiction.description}${contradiction.resolved ? ` (resolved: ${contradiction.resolution ?? 'yes'})` : ' (unresolved)'}`)
      .join('\n');
    const altText = dossier.alternativeExplanations.map((item) => `- ${item}`).join('\n');
    await write(
      'Disagreements and uncertainty',
      [
        VOICE,
        'Section: "Disagreements and uncertainty"',
        'Explain where the sources disagree, how strong each side is, and what would resolve it. Do not cite anything not in the notes below.',
        'Contradictions:',
        contradictionText,
        altText ? `Alternative explanations:\n${altText}` : '',
      ].filter(Boolean).join('\n'),
      `## Disagreements and uncertainty\n\n${contradictionText}${altText ? `\n\n${altText}` : ''}`,
      900,
      '## Disagreements and uncertainty',
    );
  }

  // Limitations and open questions are the run's own audit output; no model.
  const limits: string[] = ['## Limitations and open questions', ''];
  limits.push(...(dossier.limitations.length > 0
    ? dossier.limitations.map((item) => `- ${item}`)
    : ['- This synthesis is limited to the sources retrieved during the run.']));
  limits.push(
    ...dossier.unresolvedQuestions.map((question) => `- ${question.question} — ${question.reason}`),
  );
  parts.push(limits.join('\n'), '');

  // Sources are rendered, never generated: a model can invent a URL, this cannot.
  const sourceLines = ['## Sources', ''];
  if (dossier.sources.length === 0) {
    sourceLines.push('_No source was successfully retrieved._');
  } else {
    dossier.sources.forEach((source, index) => {
      const date = source.publishedAt ? ` · ${source.publishedAt.slice(0, 10)}` : '';
      sourceLines.push(
        `${index + 1}. [${source.title}](${source.url}) — ${source.domain} · ${source.category} · ${source.trust} · ${source.independence}${date}`,
      );
    });
  }
  parts.push(sourceLines.join('\n'));
  emit('Sources');

  const markdown = parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const citations = verifyCitations(markdown, validRefs);
  if (!citations.ok) {
    warningList.push(`${citations.orphanCitations.length} citation(s) named no retrieved source.`);
  }
  if (citations.uncitedClaims.length > 0) {
    warningList.push(`${citations.uncitedClaims.length} paragraph(s) carry numbers without a citation.`);
  }
  return { markdown, usedModel, warnings: [...new Set(warningList)], citations };
}
