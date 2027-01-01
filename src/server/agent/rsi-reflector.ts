/**
 * Server-side Gemini reflector for Recursive Self-Improvement.
 *
 * Inspects only secret-free aggregate run digests and generates validated
 * policy patch hypotheses using the active Gemini API key when available.
 */

import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { DiagnosticDigest } from '../../intelligence/rsi/analyzer';
import {
  buildReflectionPrompt,
  parseReflectedProposals,
  REFLECTOR_SYSTEM_PROMPT,
  type ReflectedProposal,
  type RsiReflector,
} from '../../intelligence/rsi/reflector';
import type { HarnessKnob } from '../../intelligence/types';
import { serverCredentials } from '../security/credentials';

const REFLECTOR_MODEL = 'gemini-4-hydrogen';
const REFLECTOR_TIMEOUT_MS = 12_000;

export interface ServerRsiReflectorOptions {
  userId?: string;
  resolveKey?: () => string | null;
}

interface StructuredProposalRow {
  problem?: string;
  hypothesis?: string;
  expectedBenefit?: string;
  risks?: string[];
  weaknessId?: string;
  categories?: string[];
  knob?: string;
  flagValue?: string;
  numberValue?: number;
  listValue?: string[];
  strategyValue?: {
    id?: string;
    rule?: string;
    categories?: string[];
    tools?: string[];
  };
}

export function resolveReflectorApiKey(options?: ServerRsiReflectorOptions): string | null {
  const direct = options?.resolveKey?.();
  if (direct && direct.trim()) return direct.trim();
  const stored = serverCredentials.resolveApiKey('google', options?.userId);
  if (stored && stored.trim()) return stored.trim();
  return null;
}

export function createServerRsiReflector(options?: ServerRsiReflectorOptions): RsiReflector {
  return async (digest: DiagnosticDigest): Promise<ReflectedProposal[]> => {
    const apiKey = resolveReflectorApiKey(options);
    if (!apiKey) return [];

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const generatePromise = ai.models.generateContent({
        model: REFLECTOR_MODEL,
        contents: buildReflectionPrompt(digest),
        config: {
          systemInstruction: REFLECTOR_SYSTEM_PROMPT,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              proposals: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    problem: { type: Type.STRING },
                    hypothesis: { type: Type.STRING },
                    expectedBenefit: { type: Type.STRING },
                    risks: { type: Type.ARRAY, items: { type: Type.STRING } },
                    weaknessId: { type: Type.STRING },
                    categories: { type: Type.ARRAY, items: { type: Type.STRING } },
                    knob: { type: Type.STRING },
                    flagValue: { type: Type.STRING },
                    numberValue: { type: Type.NUMBER },
                    listValue: { type: Type.ARRAY, items: { type: Type.STRING } },
                    strategyValue: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.STRING },
                        rule: { type: Type.STRING },
                        categories: { type: Type.ARRAY, items: { type: Type.STRING } },
                        tools: { type: Type.ARRAY, items: { type: Type.STRING } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });

      const timeoutPromise = new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), REFLECTOR_TIMEOUT_MS);
        if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
          timer.unref();
        }
      });

      const response = await Promise.race([generatePromise, timeoutPromise]);
      if (!response || !response.text) return [];

      const raw = JSON.parse(response.text) as { proposals?: StructuredProposalRow[] };
      const rows = Array.isArray(raw?.proposals) ? raw.proposals : [];
      const normalized = rows.map((row) => {
        const knob = row.knob as HarnessKnob;
        let value: unknown = row.flagValue;
        if (knob === 'prompt.strategy' && row.strategyValue) value = row.strategyValue;
        else if (knob === 'tool.preference' && Array.isArray(row.listValue)) value = row.listValue;
        else if ((knob === 'rlm.threshold' || knob === 'retry.repeat_advice') && typeof row.numberValue === 'number') {
          value = row.numberValue;
        }
        return {
          problem: row.problem,
          hypothesis: row.hypothesis,
          expectedBenefit: row.expectedBenefit,
          risks: row.risks,
          weaknessId: row.weaknessId,
          categories: row.categories,
          patch: { knob, value, ...(row.categories ? { categories: row.categories } : {}) },
        };
      });

      return parseReflectedProposals(JSON.stringify({ proposals: normalized }));
    } catch (error) {
      console.warn('[rsi-reflector] reflection call skipped', error instanceof Error ? error.message : String(error));
      return [];
    }
  };
}
