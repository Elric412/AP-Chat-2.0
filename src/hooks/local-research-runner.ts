/**
 * Browser research runner.
 *
 * This is a runtime route, not a model tool: once Research is selected the
 * deterministic engine executes directly. The model is only registered as an
 * optional plan/summary advisor.
 */

import type { InferenceParameters } from '../types/parameters';
import type { ProviderId } from '../types/models';
import type { ToolCall } from '../types/messages';
import type { ResearchModel, ResearchProfile } from '../research/types';
import { createBrowserResearchModel } from '../research/browser-model';
import { getResearchEngine, registerResearchModel } from '../web/research-runtime';
import { composeArticleFromDossier } from '../research/article';
import { renderDossierMarkdown } from '../research/synthesize';
import { toResearchMetadata } from '../research/metadata';
import { uuidv7 } from '../lib/uuid';
import { memoryServiceFor, readBrowserMemoryPolicySnapshot } from '../memory/palimpsest/browser-service';
import { applyMemoryPolicy } from '../memory/memory-service';
import { memoryPolicyFor, resolveMemoryEnabled } from '../memory/policy';
import { SessionRecorder } from '../session/recorder';
import { loadProfileForRun } from '../profiles/session';
import { describeEffectiveProfile, resolveProfile } from '../profiles/resolve';
import { assertModelPolicyForProfile } from '../profiles/enforcement';
import { researchModeSystemPrompt } from '../prompts/mode-prompts';

export interface LocalResearchRequest {
  conversationId: string;
  assistantMessageId: string;
  providerId: ProviderId;
  modelId: string;
  parameters: InferenceParameters;
  userText: string;
  profile: ResearchProfile;
  profileId?: string;
  hasBrowserKey: boolean;
  /**
   * The user's compiled personality and instructions. Research mode has no
   * agent loop to attach them to, so they go to the advisor model directly.
   */
  userPersonalization?: string | null;
  /**
   * Whether durable personal memory may be recalled for this run.
   */
  memoryEnabled?: boolean;
  signal: AbortSignal;
  onEvent: (event:
    | { type: 'tool_call'; call: ToolCall }
    | { type: 'tool_result'; callId: string; result: import('../types/messages').ToolResult }
    | { type: 'text_delta'; text: string }
  ) => void;
}

export async function runLocalResearch(req: LocalResearchRequest): Promise<{ verification?: undefined }> {
  const agentProfile = await loadProfileForRun(req.profileId);
  const effectiveProfile = resolveProfile({ profile: agentProfile, policy: { maxAuthority: 'read_only' } });
  assertModelPolicyForProfile(effectiveProfile, req.modelId, req.providerId);

  const recorder = new SessionRecorder(req.conversationId, {
    runId: req.assistantMessageId,
    turnId: req.assistantMessageId,
  });
  recorder.start(req.userText);
  recorder.record({ type: 'run/status', status: 'running' });
  recorder.record({
    type: 'profile/selected',
    profileId: effectiveProfile.profileId,
    profileVersion: effectiveProfile.profileVersion,
    fingerprint: effectiveProfile.fingerprint,
    effective: describeEffectiveProfile(effectiveProfile),
  });
  recorder.record({
    type: 'model/route',
    requested: req.modelId,
    physical: `${req.providerId}/${req.modelId}`,
    providerId: req.providerId,
    modelId: req.modelId,
    reason: 'browser research advisor route',
  });

  let researchModel: ResearchModel | null = null;
  if (req.hasBrowserKey) {
    researchModel = createBrowserResearchModel(
      req.providerId,
      req.modelId,
      req.parameters,
      req.userPersonalization,
      researchModeSystemPrompt(),
    );
    registerResearchModel(req.conversationId, researchModel);
  }

  const call: ToolCall = {
    id: uuidv7(),
    toolName: 'web_research',
    arguments: { objective: req.userText, profile: req.profile },
    status: 'executing',
  };
  req.onEvent({ type: 'tool_call', call });
  recorder.record({
    type: 'tool/call',
    callId: call.id,
    toolName: call.toolName,
    args: { objective: '[research objective]', profile: req.profile },
  });

  const { getDecryptedKey } = await import('../vault/vault-manager');
  const [tavilyKey, serperKey, braveKey, googleKey] = await Promise.all([
    getDecryptedKey('tavily').catch(() => null),
    getDecryptedKey('serper').catch(() => null),
    getDecryptedKey('brave').catch(() => null),
    getDecryptedKey('google').catch(() => null),
  ]);
  const credentials: Record<string, string> = {};
  if (tavilyKey) credentials.tavily = tavilyKey;
  if (serperKey) credentials.serper = serperKey;
  if (braveKey) credentials.brave = braveKey;
  if (googleKey) credentials.google = googleKey;

  const engine = getResearchEngine(
    req.conversationId,
    Object.keys(credentials).length > 0 ? { credentials } : undefined,
  );
  // Relevant goals and domain context shape the plan; they never become
  // evidence, and a memory failure leaves research unaffected.
  const memoryEnabled = resolveMemoryEnabled(req.memoryEnabled) && effectiveProfile.memory.scope !== 'none';
  const memoryPolicy = memoryPolicyFor(memoryEnabled, readBrowserMemoryPolicySnapshot());
  const memory = memoryPolicy.recallAllowed
    ? await applyMemoryPolicy(memoryServiceFor(), memoryPolicy).recall({
        text: req.userText,
        mode: 'research',
        sessionId: req.conversationId,
        budgetChars: 1600,
        activation: {
          conversationId: req.conversationId,
          sessionId: req.conversationId,
          executionMode: 'research',
          objective: req.userText,
        },
      }).catch(() => null)
    : null;
  const outcome = await engine.start(
    {
      objective: req.userText,
      profile: req.profile,
      conversationId: req.conversationId,
      ...(memory?.block ? { context: memory.block } : {}),
    },
    { signal: req.signal },
  );

  if (!outcome.ok) {
    const result = {
      toolCallId: call.id,
      output: `Research failed: ${outcome.error}`,
      isError: true,
      ...(outcome.run ? { research: toResearchMetadata(outcome.run) } : {}),
    };
    req.onEvent({ type: 'tool_result', callId: call.id, result });
    recorder.record({
      type: 'tool/result',
      callId: call.id,
      toolName: call.toolName,
      output: result.output,
      isError: true,
    });
    recorder.record({
      type: 'run/status',
      status: req.signal.aborted ? 'cancelled' : 'failed',
      error: outcome.error,
    });
    recorder.finish(req.signal.aborted ? 'aborted' : 'error');
    await recorder.flush();
    throw new Error(outcome.error);
  }

  const run = outcome.run;
  // Stream the article section by section, like the server route, so long
  // reports appear while the model writes instead of arriving as one block.
  let streamed = 0;
  const streamTo = (full: string): void => {
    const delta = full.slice(streamed);
    streamed = full.length;
    if (delta) req.onEvent({ type: 'text_delta', text: delta });
  };
  let article: Awaited<ReturnType<typeof composeArticleFromDossier>> | null = null;
  if (run.dossier && researchModel) {
    article = await composeArticleFromDossier(run.dossier, {
      model: researchModel,
      signal: req.signal,
      ...(req.profile === 'deep' ? { maxSections: 12 } : {}),
      onSection: (markdown) => streamTo(markdown),
    });
  }
  const degradedBanner = article && !article.usedModel
    ? '> ⚠️ No language model completed a writing call, so this is an evidence digest rather than a synthesised analysis.\n\n'
    : '';
  const markdown = `${degradedBanner}${article?.markdown
    ?? (run.dossier
      ? renderDossierMarkdown(run.dossier)
      : `# Research — ${run.contract.objective}\n\nThe investigation ended without a synthesized report.`)}`;
  const remainder = markdown.slice(streamed);
  if (remainder) req.onEvent({ type: 'text_delta', text: remainder });
  const toolResult = {
    toolCallId: call.id,
    output: markdown,
    isError: false,
    research: toResearchMetadata(run),
    ...(run.dossier?.sources.length
      ? {
          searchResults: run.dossier.sources.slice(0, 24).map((source) => ({
            title: source.title,
            url: source.url,
            snippet: `${source.category} · ${source.independence}`,
            source: source.domain,
            fetchedAt: Date.now(),
          })),
        }
      : {}),
  };
  req.onEvent({
    type: 'tool_result',
    callId: call.id,
    result: toolResult,
  });
  recorder.record({
    type: 'tool/result',
    callId: call.id,
    toolName: call.toolName,
    output: `Research completed (${run.dossier?.sources.length ?? 0} sources)`,
    isError: false,
  });
  recorder.record({ type: 'run/status', status: 'completed' });
  recorder.finish('complete');
  await recorder.flush();
  return {};
}
