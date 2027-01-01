import type { DurableRun } from '../types';
import type { StreamMessage, StreamRequest } from '../../adapters/types';
import { runManager } from '../runtime/run-manager';
import { durableStore } from '../storage/durable-store';
import { serverCredentials } from '../security/credentials';
import { getAdapter } from '../../adapters/registry';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { resolveParameters } from '../../engine/parameter-resolver';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { resolveServerDesignContext, validateDesignRunContext } from '../../design-systems/server-repository';
import { describeDesignSelection } from '../../design-systems/context';
import { constraintSummary } from '../../design-systems/constraints';

export async function executeComparisonRun(
  run: DurableRun,
  abortSignal: AbortSignal,
): Promise<void> {
  const modelIds = run.config.comparisonModelIds || [run.config.modelId];
  const panes: Record<string, {
    modelId: string;
    status: string;
    text: string;
    thinking: string;
    latency: number;
    error?: string;
  }> = {};

  for (const mid of modelIds) {
    panes[mid] = {
      modelId: mid,
      status: 'streaming',
      text: '',
      thinking: '',
      latency: 0,
    };
  }

  // Same validated design context for every pane: routing once keeps the
  // comparison honest, since each pane must see the same constraints.
  const designResolution = resolveServerDesignContext(run.input.text, validateDesignRunContext({
    settings: run.config.design,
    projectDesign: run.config.designProject ?? null,
    explicitIds: run.config.designExplicitIds,
    excludeIds: run.config.designExcludeIds,
  }));
  const designBlock = designResolution.context.block;
  runManager.appendEvent(run.id, 'design_systems_selected', {
    runId: run.id,
    intent: designResolution.context.route.intent,
    selected: designResolution.context.selected,
    excluded: designResolution.context.route.excluded,
    reasonCodes: designResolution.context.route.selected.flatMap((entry) => entry.reasonCodes),
    tokenEstimate: designResolution.context.tokenEstimate,
    explanation: describeDesignSelection(designResolution.context),
    ...(designResolution.context.constraints ? {
      palette: designResolution.context.constraints.palette.slice(0, 6),
      constraintSummary: constraintSummary(designResolution.context.constraints),
    } : {}),
  });

  // Run all models in parallel on server, guaranteeing completion events per pane
  await Promise.all(
    modelIds.map(async (modelId) => {
      const start = Date.now();
      let completedEmitted = false;

      try {
        const model = MODEL_REGISTRY.find((m) => m.id === modelId);
        const providerId = model?.providerId || 'google';
        const adapter = getAdapter(providerId);

        if (!adapter) {
          throw new Error(`No adapter found for provider: ${providerId}`);
        }

        const apiKey = serverCredentials.resolveApiKey(
          providerId,
          run.userId,
          run.config.credentials,
          run.config.apiKey,
        );

        if (apiKey === null && providerId !== 'google' && providerId !== 'ollama') {
          throw new Error(`No API key configured for provider: ${providerId}`);
        }

        const contextMessages: StreamMessage[] = [
          ...(designBlock ? [{ role: 'system' as const, content: [{ type: 'text' as const, text: designBlock }] }] : []),
          {
            role: 'user',
            content: [{ type: 'text', text: run.input.text }],
          },
        ];

        const streamRequest: StreamRequest = {
          model: modelId,
          messages: contextMessages,
          // Each pane resolves against its OWN model, so one model's declared
          // temperature is not imposed on the other panes.
          parameters: model
            ? resolveParameters(run.config.parameters ?? {}, model)
            : { ...DEFAULT_PARAMETERS, ...(run.config.parameters ?? {}) },
          signal: abortSignal,
        };

        const stream = adapter.stream(apiKey ?? '', streamRequest);
        for await (const event of stream) {
          if (abortSignal.aborted) break;

          // Stream only the new chunk; replaying the whole accumulated pane on
          // every token made the event log and each SSE frame grow quadratically.
          if (event.type === 'delta_text' && event.content) {
            panes[modelId].text += event.content;
            panes[modelId].latency = Date.now() - start;
            runManager.appendEvent(run.id, 'comparison_pane_delta', {
              runId: run.id,
              modelId,
              textDelta: event.content,
            });
          } else if (event.type === 'delta_thinking' && event.content) {
            panes[modelId].thinking += event.content;
            runManager.appendEvent(run.id, 'comparison_pane_delta', {
              runId: run.id,
              modelId,
              thinkingDelta: event.content,
            });
          } else if (event.type === 'error' && event.error) {
            throw new Error(event.error.message || 'Error occurred during streaming');
          }
        }

        panes[modelId].status = abortSignal.aborted ? 'error' : 'complete';
        panes[modelId].latency = Date.now() - start;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        panes[modelId].status = 'error';
        panes[modelId].error = msg;
        panes[modelId].latency = Date.now() - start;
      } finally {
        if (!completedEmitted) {
          completedEmitted = true;
          runManager.appendEvent(run.id, 'comparison_pane_complete', {
            runId: run.id,
            modelId,
            pane: panes[modelId],
          });
        }
      }
    }),
  );

  durableStore.updateRun(run.id, {
    output: {
      comparisonPanes: panes,
    },
  });
}
