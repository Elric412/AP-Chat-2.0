/**
 * Maps agent-runner request observations to persisted Context Observatory
 * manifests. One manifest exists per actual model invocation.
 */

import type { ModelRequestObservation, ModelRequestObserver } from '../../agent/model-observation';
import type { ContextObservatoryService } from './observatory';

function failurePhaseFor(phase: string): 'pre_dispatch' | 'transport' | 'provider' {
  if (phase === 'pre_dispatch') return 'pre_dispatch';
  if (phase === 'transport') return 'transport';
  return 'provider';
}

export function createServerModelObserver(service: ContextObservatoryService): ModelRequestObserver {
  return (observation: ModelRequestObservation) => {
    if (observation.phase === 'compiled') {
      const snapshot = observation.context.snapshot;
      service.recordCompiled({
        snapshot,
        executionSurface: observation.context.executionSurface,
        objective: observation.context.objective,
        userId: observation.context.userId,
        conversationId: observation.context.conversationId ?? null,
        ...(observation.context.parentExecutionId ? { parentExecutionId: observation.context.parentExecutionId } : {}),
        requestId: observation.requestId,
        turnId: `${snapshot.turnId}#${observation.turnIndex}`,
      });
      return;
    }
    if (observation.phase === 'dispatch') {
      service.recordDispatch(observation.requestId, {
        providerId: observation.providerId,
        modelId: observation.modelId,
        messages: observation.boundary.messages,
        ...(observation.boundary.tools ? { tools: observation.boundary.tools } : {}),
        serializedBytes: observation.serializedBytes,
        notes: [`provider invocation attempt ${observation.attempt + 1}`],
      });
      return;
    }
    if (observation.phase === 'response') {
      const usage = observation.usage;
      service.recordResponse(observation.requestId, {
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        cacheReadTokens: usage?.cacheReadTokens ?? null,
        cacheWriteTokens: usage?.cacheWriteTokens ?? null,
        reasoningTokens: usage?.reasoningTokens ?? null,
        finishReason: usage?.finishReason ?? null,
      });
      return;
    }
    if (observation.phase === 'not_dispatched') {
      service.recordNotDispatched(observation.requestId, {
        phase: failurePhaseFor(observation.failure.phase),
        kind: observation.failure.kind,
        message: observation.failure.message?.slice(0, 200) ?? null,
        uncertain: false,
      });
      return;
    }
    if (observation.phase === 'failure') {
      const failure = {
        phase: failurePhaseFor(observation.failure.phase),
        kind: observation.failure.kind,
        message: observation.failure.message?.slice(0, 200) ?? null,
        uncertain: observation.failure.uncertain,
      };
      if (observation.failure.uncertain) service.recordDeliveryUncertain(observation.requestId, failure);
      else service.recordFailure(observation.requestId, failure);
    }
  };
}
