import type { TaskGraph } from '../task-graph';
import type { ReviewVerdict } from '../../types/swarm/verification';
import type { TaskNode, TaskEdge } from '../../types/swarm/task-graph';
import type { RunId, TaskId } from '../../types/swarm/ids';
import { newTaskId } from '../../types/swarm/ids';

export interface ReplanDecision {
  shouldReplan: boolean;
  reason: string;
  newNodes: TaskNode[];
  newEdges: TaskEdge[];
}

export class AdaptiveReplanner {
  private readonly maxReplanBudget: number;

  constructor(maxReplanBudget: number = 2) {
    this.maxReplanBudget = maxReplanBudget;
  }

  /**
   * Decide whether to formulate targeted follow-up tasks based on verification verdicts and failures.
   */
  evaluateReplan(
    runId: RunId,
    graph: TaskGraph,
    failedVerdicts: ReviewVerdict[],
    currentReplanCount: number,
  ): ReplanDecision {
    if (currentReplanCount >= this.maxReplanBudget) {
      return {
        shouldReplan: false,
        reason: `Replan budget exhausted (max ${this.maxReplanBudget})`,
        newNodes: [],
        newEdges: [],
      };
    }

    if (failedVerdicts.length === 0) {
      return {
        shouldReplan: false,
        reason: 'No failed verification verdicts to remediate',
        newNodes: [],
        newEdges: [],
      };
    }

    const newNodes: TaskNode[] = [];
    const newEdges: TaskEdge[] = [];

    for (const verdict of failedVerdicts) {
      if (!verdict.taskId) continue;
      const originalNode = graph.getNode(verdict.taskId);
      if (!originalNode) continue;

      // Information value check: if gaps are empty or score is already acceptable, skip
      if (verdict.status === 'accepted' || verdict.gaps.length === 0) {
        continue;
      }

      const remediationTitle = `Remediate: ${originalNode.title}`;
      const remediationInstruction = [
        `Previous attempt for "${originalNode.title}" had the following gaps:`,
        verdict.gaps.map((g) => `- ${g}`).join('\n'),
        verdict.suggestedRemediation ? `\nSuggested Action: ${verdict.suggestedRemediation}` : '',
        `\nPlease generate a corrected, complete, and validated output satisfying these requirements.`,
      ].join('\n');

      const followUpId = newTaskId();
      const followUpNode: TaskNode = {
        id: followUpId,
        runId,
        title: remediationTitle,
        instruction: remediationInstruction,
        status: 'pending',
        depth: Math.min(originalNode.depth + 1, 3),
        dependsOn: [originalNode.id],
        assignedAgentId: null,
        suggestedSkillId: originalNode.suggestedSkillId,
        agentRole: originalNode.agentRole ? `Senior ${originalNode.agentRole}` : 'Remediation Specialist',
        agentSystemPrompt: `You are a specialist tasked with fixing quality issues found in a previous task attempt.\nAddress all gaps thoroughly.`,
        result: null,
        error: null,
        tokenUsage: null,
        startedAt: null,
        finishedAt: null,
        contract: {
          objective: remediationInstruction,
          role: originalNode.agentRole || 'Remediation Specialist',
          inputs: { parentTaskId: originalNode.id, gaps: verdict.gaps },
          successCriteria: verdict.gaps,
          parentTaskId: originalNode.id,
          provenance: {
            createdBy: 'replanner',
            reason: `Fix gaps: ${verdict.gaps.join(', ')}`,
            depth: originalNode.depth + 1,
          },
        },
      };

      // Check if duplicate already exists in graph
      const duplicate = graph.findDuplicateNode(followUpNode.contract!.fingerprint || '');
      if (duplicate) {
        continue;
      }

      newNodes.push(followUpNode);
      newEdges.push({
        from: originalNode.id,
        to: followUpId,
        kind: 'depends_on',
      });
    }

    if (newNodes.length === 0) {
      return {
        shouldReplan: false,
        reason: 'No high-value distinct remediation tasks formulated',
        newNodes: [],
        newEdges: [],
      };
    }

    return {
      shouldReplan: true,
      reason: `Formulated ${newNodes.length} targeted remediation task(s) to address verification gaps`,
      newNodes,
      newEdges,
    };
  }
}
