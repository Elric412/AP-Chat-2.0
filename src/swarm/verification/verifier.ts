import type {
  ReviewVerdict,
  ReviewVerdictStatus,
  VerificationCheck,
  VerificationConfig,
  VerificationCriterion,
  VerificationInput,
  VerificationResult,
  CandidateComparisonInput,
  CandidateComparisonResult,
  CandidateSelectionResult,
  VerificationCandidate,
} from '../../types/swarm/verification';
import type { TaskNode } from '../../types/swarm/task-graph';
import type { SwarmArtifact } from '../../types/swarm/artifacts';
import type { AgentId } from '../../types/swarm/ids';
import { LLMVerifierEngine, DEFAULT_CRITERIA } from './llm-verifier';
import { uuidv7 } from '../../lib/uuid';
import { validateTechnicalOutput, type TechnicalValidationReport } from '../technical/artifact-validator';
import type { AgentLLMModelTarget } from '../agent-llm';
import { buildDeterministicVerifierFeedback } from '../../context-integrity/verification';

export interface VerifierOptions {
  strictness?: 'permissive' | 'balanced' | 'strict';
  config?: Partial<VerificationConfig>;
  llmVerifier?: LLMVerifierEngine;
  /** The caller's provider key (required on the server, where there is no vault). */
  apiKey?: string;
  /** Compatible verifier fallback models from user-configured providers. */
  fallbackModels?: AgentLLMModelTarget[];
}

export class Verifier {
  private readonly strictness: 'permissive' | 'balanced' | 'strict';
  private readonly config?: Partial<VerificationConfig>;
  private readonly llmVerifier: LLMVerifierEngine;

  constructor(options: VerifierOptions = {}) {
    this.strictness = options.strictness ?? options.config?.strictness ?? 'balanced';
    this.config = options.config;
    this.llmVerifier = options.llmVerifier ?? new LLMVerifierEngine(options.config?.verifierModel, undefined, options.apiKey, {
      fallbackModels: options.fallbackModels ?? options.config?.fallbackModels,
    });
  }

  /**
   * Main task verification entry point:
   * 1. Evaluates deterministic domain & structural checks (code syntax, balanced brackets, sources).
   * 2. Evaluates fine-grained LLM-as-a-Verifier criteria when enabled.
   * 3. Produces actionable verdict with decision, continuous score, gaps, and remediation.
   */
  async verifyTask(
    node: TaskNode,
    agentId: AgentId,
    output: string,
    artifact?: SwarmArtifact,
    context?: { systemObjective?: string; dependenciesOutputs?: Record<string, string> },
    signal?: AbortSignal,
  ): Promise<VerificationResult> {
    const startTime = Date.now();
    const checks: VerificationCheck[] = [];
    const gaps: string[] = [];
    const role = (node.agentRole || node.contract?.role || '').toLowerCase();
    const taskType = node.contract?.dependencyArtifactTypes?.[0] || '';
    const verifierId = uuidv7();

    // 1. Deterministic Structural Check: Non-empty output
    const hasContent = Boolean(output && output.trim().length > 0);
    checks.push({
      name: 'non_empty_output',
      passed: hasContent,
      score: hasContent ? 1 : 0,
      message: hasContent ? 'Output is substantive' : 'Output is empty',
    });
    if (!hasContent) gaps.push('Output lacks substantive content');

    // 2. Deterministic Domain Checks
    const isResearch = role.includes('research') || role.includes('scout') || taskType.includes('research') || node.title.toLowerCase().includes('research') || node.title.toLowerCase().includes('scout') || node.title.toLowerCase().includes('feasibility');
    const isCode = role.includes('code') || role.includes('builder') || role.includes('developer') || taskType.includes('code') || (node.title.toLowerCase().includes('code') && !node.title.toLowerCase().includes('oqr')) || (node.title.toLowerCase().includes('implement') && !node.title.toLowerCase().includes('oqr') && role !== 'oqr implementer');

    if (isResearch) {
      this.verifyResearchTask(output, artifact, checks, gaps);
    } else if (isCode) {
      this.verifyCodeTask(output, artifact, checks, gaps);
    } else {
      this.verifyGeneralTask(node, output, artifact, checks, gaps);
    }

    // 3. Deterministic Success Criteria evaluation
    if (node.contract?.successCriteria && node.contract.successCriteria.length > 0) {
      for (const criterion of node.contract.successCriteria) {
        const passed = this.evaluateCriterion(criterion, output);
        checks.push({
          name: `criteria_${criterion.slice(0, 30)}`,
          passed,
          score: passed ? 1 : 0,
          message: passed ? `Met criterion: ${criterion}` : `Unmet criterion: ${criterion}`,
        });
        if (!passed) gaps.push(`Failed to satisfy: ${criterion}`);
      }
    }

    // 4. Technical artifact validation and claim integrity (deterministic).
    const technicalReport = validateTechnicalOutput(output, context?.systemObjective ?? node.instruction ?? '');
    const criticalIssues = technicalReport.issues.filter((issue) => issue.severity === 'critical');
    const majorIssues = technicalReport.issues.filter((issue) => issue.severity === 'major');
    if (technicalReport.hasCode || technicalReport.issues.length > 0) {
      const issues = [...criticalIssues, ...majorIssues];
      const passed = issues.length === 0;
      checks.push({
        name: 'technical_artifact_quality',
        passed,
        score: passed ? 1 : criticalIssues.length > 0 ? 0.1 : 0.45,
        message: passed
          ? 'Technical artifacts passed deterministic checks'
          : `Technical artifact issues: ${issues.map((issue) => issue.message).join(' ')}`,
        details: { issues },
      });
      for (const issue of issues) gaps.push(`${issue.kind.replace(/_/g, ' ')}: ${issue.message}`);
    }
    const claimIssues = technicalReport.claims.filter((claim) => claim.severity !== 'minor');
    if (technicalReport.claims.length > 0) {
      const passed = claimIssues.length === 0;
      const invented = technicalReport.claims.some((claim) => claim.kind === 'invented_user_constraint');
      checks.push({
        name: 'claim_integrity',
        passed,
        score: passed ? 1 : invented ? 0.1 : 0.3,
        message: passed
          ? 'Claims are qualified or evidence-backed'
          : `Claim integrity issues: ${technicalReport.claims.map((claim) => claim.message).join(' ')}`,
        details: { claims: technicalReport.claims },
      });
      for (const claim of technicalReport.claims) gaps.push(`${claim.kind.replace(/_/g, ' ')}: ${claim.message}`);
    }

    const totalDetScore = checks.reduce((sum, c) => sum + c.score, 0);
    const deterministicScore = checks.length > 0 ? totalDetScore / checks.length : 1.0;
    const technicalFailFailed = checks.some((c) => !c.passed && c.name === 'technical_artifact_quality' && (c.details?.issues as TechnicalValidationReport['issues'] | undefined)?.some((i) => i.severity === 'critical') === true);
    const claimFailFailed = checks.some((c) => !c.passed && c.name === 'claim_integrity' && (c.details?.claims as TechnicalValidationReport['claims'] | undefined)?.some((cl) => cl.severity === 'critical') === true);
    const hasCriticalDeterministicFailures = checks.some((c) => !c.passed && c.name === 'non_empty_output')
      || technicalFailFailed
      || claimFailFailed;
    const functionalChecksPassed = !hasCriticalDeterministicFailures;

    // Check if LLM-as-a-Verifier is enabled
    const isLLMEnabled = this.config?.enabled !== false;

    if (!isLLMEnabled) {
      // Deterministic heuristic mode
      const thresholds = this.config?.thresholds ?? {
        acceptThreshold: 0.75,
        followupThreshold: 0.50,
        replanThreshold: 0.35,
      };

      let status: ReviewVerdictStatus = 'accepted';
      let decision: 'accept' | 'reject' | 'needs_followup' | 'needs_replan' = 'accept';

      if (hasCriticalDeterministicFailures || deterministicScore < thresholds.replanThreshold) {
        status = 'rejected';
        decision = 'reject';
      } else if (deterministicScore >= thresholds.acceptThreshold) {
        status = 'accepted';
        decision = 'accept';
      } else if (deterministicScore >= thresholds.followupThreshold) {
        status = 'needs_followup';
        decision = 'needs_followup';
      } else {
        status = 'needs_replan';
        decision = 'needs_replan';
      }

      const feedback = buildDeterministicVerifierFeedback(checks, gaps);

      return {
        id: verifierId,
        taskId: node.id,
        agentId,
        runId: node.runId,
        status,
        overallScore: Number(deterministicScore.toFixed(2)),
        criteriaScores: [],
        deterministicChecks: checks,
        decision,
        feedback,
        strengths: checks.filter((c) => c.passed).map((c) => c.message),
        weaknesses: checks.filter((c) => !c.passed).map((c) => c.message),
        gaps,
        suggestedRemediation: gaps.length > 0 ? `Address the following gaps: ${gaps.join(', ')}` : undefined,
        evaluations: 1,
        latencyMs: Date.now() - startTime,
        scoreMethod: 'heuristic_deterministic',
        calibrated: true,
        functionalChecksPassed,
        semanticStatus: 'not_run',
        verifiedAt: Date.now(),
      };
    }

    // Build LLM Verifier input with criteria
    const criteria: VerificationCriterion[] = this.config?.criteria && this.config.criteria.length > 0
      ? this.config.criteria
      : this.buildCriteriaForNode(node, isResearch, isCode);

    const verificationInput: VerificationInput = {
      taskId: node.id,
      agentId,
      runId: node.runId,
      problem: `[TASK: ${node.title}]\n${node.instruction || node.title}`,
      candidate: {
        id: artifact?.id ?? undefined,
        type: artifact?.type,
        content: output,
        citations: artifact?.citations,
        metadata: artifact?.metadata,
      },
      criteria,
      context: {
        systemObjective: context?.systemObjective ?? undefined,
        role: node.agentRole ?? undefined,
        dependenciesOutputs: context?.dependenciesOutputs,
      },
      options: this.config,
      signal,
    };

    const llmResult = await this.llmVerifier.verify(verificationInput);

    // Merge deterministic checks into LLM result
    const allGaps = Array.from(new Set([...gaps, ...llmResult.gaps]));
    const combinedChecks = [...checks, ...llmResult.deterministicChecks];

    const thresholdsForError = this.config?.thresholds ?? {
      acceptThreshold: 0.75,
      followupThreshold: 0.5,
      replanThreshold: 0.35,
    };
    let finalDecision = llmResult.decision;
    let finalStatus = llmResult.status;
    let finalScore = llmResult.overallScore;

    if (llmResult.scoreMethod === 'fallback_calibrated' || llmResult.feedback?.includes('Verifier invocation error')) {
      // The verifier itself failed. A deterministic score fallback must not
      // upgrade the result to a trusted accept; it becomes unverified and the
      // dependency gate decides what happens next.
      finalScore = Number(deterministicScore.toFixed(2));
      if (hasCriticalDeterministicFailures || deterministicScore < thresholdsForError.replanThreshold) {
        finalDecision = 'reject';
        finalStatus = 'rejected';
      } else {
        // A provider outage never turns a plausible result into either an
        // acceptance or a correctness failure: it remains unverified.
        finalDecision = 'needs_followup';
        finalStatus = 'needs_followup';
      }
    } else if (hasCriticalDeterministicFailures) {
      finalDecision = 'reject';
      finalStatus = 'rejected';
      finalScore = Math.min(finalScore, 0.3);
    }

    const verifierFailed =
      llmResult.scoreMethod === 'fallback_calibrated' ||
      llmResult.feedback?.includes('Verifier invocation error') === true;
    const deterministicReject = finalStatus === 'rejected' && hasCriticalDeterministicFailures && !verifierFailed;
    return {
      ...llmResult,
      ...(deterministicReject ? { feedback: `Deterministic validation rejected the output: ${gaps.join('; ')}` } : {}),
      id: verifierId,
      ...(verifierFailed ? { unverified: true } : {}),
      functionalChecksPassed,
      semanticStatus: verifierFailed ? 'unavailable' : (finalStatus === 'accepted' ? 'passed' : 'failed'),
      overallScore: finalScore,
      deterministicChecks: combinedChecks,
      decision: finalDecision,
      status: finalStatus,
      gaps: allGaps,
      suggestedRemediation: allGaps.length > 0
        ? `Remediate the following issues:\n${allGaps.map((g, i) => `${i + 1}. ${g}`).join('\n')}`
        : undefined,
      verifiedAt: Date.now(),
    };
  }

  /**
   * Pairwise comparison between Candidate A and Candidate B.
   */
  async compareCandidates(
    problem: string,
    candidateA: VerificationCandidate,
    candidateB: VerificationCandidate,
    criteria?: VerificationCriterion[],
    signal?: AbortSignal,
  ): Promise<CandidateComparisonResult> {
    return this.llmVerifier.compare({
      problem,
      candidateA,
      candidateB,
      criteria,
      signal,
      verifierModel: this.config?.verifierModel,
    });
  }

  /**
   * Select best candidate using Probabilistic Pivot Tournament.
   */
  async selectBestCandidate(
    candidates: VerificationCandidate[],
    problem: string,
    criteria?: VerificationCriterion[],
    signal?: AbortSignal,
  ): Promise<CandidateSelectionResult> {
    return this.llmVerifier.select(candidates, problem, {
      criteria,
      strategy: this.config?.candidateSelectionStrategy ?? 'probabilistic_pivot_tournament',
      signal,
      verifierModel: this.config?.verifierModel,
    });
  }

  private buildCriteriaForNode(
    node: TaskNode,
    isResearch: boolean,
    isCode: boolean,
  ): VerificationCriterion[] {
    const list: VerificationCriterion[] = [...DEFAULT_CRITERIA];

    if (isCode) {
      list.push({
        id: 'code_validity',
        name: 'Code Implementation & Syntax',
        description: 'Code snippets are executable, syntactically correct, and follow robust design patterns.',
        weight: 1.5,
        required: true,
        category: 'code',
        minimumScore: 0.6,
      });
    }

    if (isResearch) {
      list.push({
        id: 'research_depth',
        name: 'Research Depth & Sourcing',
        description: 'Analysis provides thorough domain insights with grounded citations and references.',
        weight: 1.3,
        required: false,
        category: 'evidence',
        minimumScore: 0.5,
      });
    }

    if (node.contract?.successCriteria && node.contract.successCriteria.length > 0) {
      node.contract.successCriteria.forEach((sc, idx) => {
        list.push({
          id: `contract_spec_${idx + 1}`,
          name: `Contract Requirement: ${sc.slice(0, 40)}`,
          description: sc,
          weight: 1.2,
          required: true,
          category: 'instruction_following',
          minimumScore: 0.5,
        });
      });
    }

    return list;
  }

  private verifyResearchTask(
    output: string,
    artifact: SwarmArtifact | undefined,
    checks: VerificationCheck[],
    gaps: string[],
  ): void {
    const hasUrls = /(https?:\/\/[^\s]+|\[[^\]]+\]\([^)]+\))/i.test(output);
    const hasCitationsInArtifact = Boolean(artifact?.citations && artifact.citations.length > 0);
    const hasEvidence = hasUrls || hasCitationsInArtifact || /source:|reference:|evidence:/i.test(output);

    checks.push({
      name: 'citation_evidence',
      passed: hasEvidence || this.strictness === 'permissive',
      score: hasEvidence ? 1 : (this.strictness === 'strict' ? 0.4 : 0.8),
      message: hasEvidence ? 'Research contains source evidence or citations' : 'No explicit URLs or external references detected',
    });
    if (!hasEvidence && this.strictness === 'strict') {
      gaps.push('Research output lacks source citations or references');
    }

    const contradictoryPhrases = [
      /however it is impossible.*and definitely possible/i,
      /on one hand it is true.*it is strictly false/i,
      /cannot be done.*is completely supported/i,
    ];
    const isContradictory = contradictoryPhrases.some((p) => p.test(output));
    checks.push({
      name: 'no_contradictions',
      passed: !isContradictory,
      score: isContradictory ? 0 : 1,
      message: isContradictory ? 'Detected contradictory assertions in findings' : 'No obvious contradictions found',
    });
    if (isContradictory) {
      gaps.push('Detected contradictory claims in findings');
    }
  }

  private verifyCodeTask(
    output: string,
    _artifact: SwarmArtifact | undefined,
    checks: VerificationCheck[],
    gaps: string[],
  ): void {
    const hasCodeBlock = /```[\s\S]*?```/.test(output) || /function|class|const|let|import|def\s+/i.test(output);
    checks.push({
      name: 'code_presence',
      passed: hasCodeBlock,
      score: hasCodeBlock ? 1 : 0.2,
      message: hasCodeBlock ? 'Contains code blocks or executable statements' : 'Missing code implementations',
    });
    if (!hasCodeBlock) {
      gaps.push('Coding task output did not contain concrete code snippets');
    }

    let balanced = true;
    const codeMatches = Array.from(output.matchAll(/```(?:[a-z0-9]+)?\n([\s\S]*?)```/gi));
    if (codeMatches.length > 0) {
      const stack: string[] = [];
      const openBrackets = new Set(['{', '(', '[']);
      const closeBrackets = new Map([['}', '{'], [')', '('], [']', '[']]);
      const codeText = codeMatches.map((m) => m[1]).join('\n');

      for (let i = 0; i < codeText.length; i++) {
        const char = codeText[i];
        if (openBrackets.has(char)) {
          stack.push(char);
        } else if (closeBrackets.has(char)) {
          const expected = closeBrackets.get(char);
          if (stack.length === 0 || stack.pop() !== expected) {
            balanced = false;
            break;
          }
        }
      }
      if (stack.length > 0) balanced = false;
    }

    checks.push({
      name: 'code_syntax',
      passed: balanced,
      score: balanced ? 1 : 0.3,
      message: balanced ? 'Code structural brackets are balanced' : 'Mismatched or unclosed brackets in code',
    });
    if (!balanced) {
      gaps.push('Code contains unmatched brackets or truncated syntax');
    }
  }

  private verifyGeneralTask(
    node: TaskNode,
    output: string,
    artifact: SwarmArtifact | undefined,
    checks: VerificationCheck[],
    gaps: string[],
  ): void {
    if (node.contract?.expectedOutputSchema) {
      const isJson = /^\s*\{[\s\S]*\}\s*$/.test(output) || (typeof artifact?.payload === 'object' && artifact?.payload !== null);
      checks.push({
        name: 'schema_compliance',
        passed: isJson,
        score: isJson ? 1 : 0.5,
        message: isJson ? 'Output matches expected structured format' : 'Expected structured schema output',
      });
      if (!isJson) gaps.push('Output was expected to be structured data');
    }
  }

  private evaluateCriterion(criterion: string, output: string): boolean {
    if (!output || !output.trim()) return false;
    const stopWords = new Set(['should', 'must', 'with', 'that', 'this', 'from', 'user', 'user\'s', 'result', 'satisfies', 'requested', 'outcome']);
    const keywords = criterion.toLowerCase().split(/\s+/).filter((w) => w.length > 3 && !stopWords.has(w));
    if (keywords.length === 0) return true;
    const lowerOutput = output.toLowerCase();
    const matches = keywords.filter((k) => lowerOutput.includes(k));
    return matches.length > 0 || output.trim().length > 20;
  }
}
