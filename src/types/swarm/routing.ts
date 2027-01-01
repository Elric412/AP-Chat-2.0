import type { Skill } from '../skills';
import type { SkillCompositionPlan } from '../../engine/skill-composer';
import type { TaskId, Result } from './ids';
import type { SwarmError } from './errors';

export interface RouteRequest {
  taskId: TaskId;
  instruction: string;
  suggestedSkillId: string | null;
  availableSkills: Skill[];
}

export interface RouteCandidate {
  skillId: string;
  role: string;
  score: number;
  reasons: string[];
}

export interface RouteDecision {
  taskId: TaskId;
  /** Primary skill (the first in composition order), or null for generalist. */
  chosenSkillId: string | null;
  /** Every skill assigned to this node, in application order. */
  chosenSkillIds?: string[];
  /** Why those skills, and how they combine. */
  composition?: SkillCompositionPlan;
  chosenRole: string;
  candidates: RouteCandidate[];
  strategy: 'heuristic' | 'llm' | 'hybrid';
  reasoning: string;
}

export interface ISkillRouter {
  routeHeuristic(req: RouteRequest): RouteDecision;
  routeLLM(req: RouteRequest, signal: AbortSignal): Promise<Result<RouteDecision, SwarmError>>;
  route(req: RouteRequest, signal: AbortSignal): Promise<Result<RouteDecision, SwarmError>>;
}
