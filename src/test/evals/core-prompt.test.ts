/**
 * Canonical core prompt evaluation suite — AP-Chat Core v1.0.0.
 *
 * Reproduces the twelve behavioural fixtures from the v1.0 specification
 * against the real runtime pieces that shape a turn: the interaction decision,
 * the tool gate, the dialogue policy, the skill matcher, the design-system
 * router and the composed system prompt. It checks the prompt-level rules and
 * the runtime routing that must agree with them, so a failure can be attributed
 * to the prompt, the context assembly or the runtime layer instead of being
 * blamed on the model.
 *
 * Offline structural checks; live model probes belong to the opt-in provider
 * evaluation described in docs/prompt-evaluations.md.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resolveDialoguePolicy,
  resolveInteraction,
  renderDialoguePolicy,
} from '../../interaction';
import { gateInteractionTools, shouldInitializeAgentTask } from '../../interaction/gating';
import { textWantsTools } from '../../lib/tool-router';
import { buildSystemPrompt, composePrompt } from '../../agent/system-prompt';
import {
  activeCorePrompt,
  corePromptHash,
  corePromptMetadata,
  resolveCorePromptVersion,
} from '../../prompts/core';
import { inspectPromptComposition, summarizePromptComposition } from '../../prompts/composition';
import { matchSkillsForTask } from '../../engine/skill-injector';
import { listServerDesignSystems, loadServerDesignSystem } from '../../design-systems/server-repository';
import { resolveDesignRoute } from '../../design-systems/router';
import { DEFAULT_DESIGN_SYSTEM_SETTINGS } from '../../types/design-systems';
import type { PromptMode } from '../../agent/system-prompt';
import type { Skill } from '../../types/skills';

const NOW = new Date('2026-11-11T09:30:00Z');
const CORE_TOOLS = ['web_search', 'web_open', 'read_file', 'write_file', 'memory_search', 'load_skill'];
const ALL_TOOLS = [
  'web_search', 'web_open', 'read_file', 'write_file', 'edit_file', 'run_list', 'run_shell',
  'memory_search', 'memory_write', 'memory_manage', 'update_plan', 'create_plugin',
  'manage_plugins', 'load_skill', 'read_skill_file',
];
const MUTATING_NAMES = ['write_file', 'edit_file', 'run_shell', 'memory_write', 'memory_manage', 'create_plugin', 'manage_plugins'];

const CORE_MARKER = 'AP-Chat, an intelligent, adaptable assistant and collaborative work partner';
const VIDEO_GAME_QUESTION =
  'If your life were a video game, what would the title of the level you\'re currently on?';

function turn(text: string, mode: 'chat' | 'agent' = 'agent') {
  const decision = resolveInteraction({ text, mode, agentMode: mode === 'agent', memoryEnabled: true });
  const gate = gateInteractionTools({
    decision,
    availableToolNames: ALL_TOOLS,
    textSignalsTools: textWantsTools(text),
  });
  return {
    decision,
    gate,
    policy: resolveDialoguePolicy(decision),
    policyText: renderDialoguePolicy(decision),
    wantsTools: textWantsTools(text),
  };
}

function allowed(gate: ReturnType<typeof gateInteractionTools>): readonly string[] {
  return gate.allowedToolNames ?? ALL_TOOLS;
}

function coreSections(mode: PromptMode = 'chat') {
  const composition = composePrompt({
    mode,
    toolNames: CORE_TOOLS,
    hasSkills: true,
    userPrompt: 'Match the interaction.',
    now: NOW,
  });
  return {
    composition,
    prompt: composition.text,
    core: composition.sections.filter((section) => section.source === 'core'),
  };
}

describe('canonical core prompt registry', () => {
  it('resolves one active, versioned core prompt', () => {
    const active = activeCorePrompt();
    expect(active.id).toBe('ap-chat-core');
    expect(active.version).toBe('1.0.0');
    expect(active.status).toBe('active');
    expect(resolveCorePromptVersion()).toBe(active);
    expect(resolveCorePromptVersion('ap-chat-core@1.0.0')).toBe(active);
    expect(resolveCorePromptVersion('1.0.0')).toBe(active);
    expect(() => resolveCorePromptVersion('ap-chat-core@9.9.9')).toThrow(/Unknown core prompt version/);
  });

  it('exposes stable metadata and a deterministic hash', () => {
    const first = corePromptMetadata();
    const second = corePromptMetadata(activeCorePrompt());
    expect(first).toEqual(second);
    expect(first.hash).toBe(corePromptHash());
    expect(first.hash).toMatch(/^[0-9a-f]{8}-[0-9a-f]+$/);
    expect(first.hash).not.toBe('0-0');
    for (const id of [
      'identity', 'hierarchy', 'intent', 'conversation', 'memory', 'tools', 'planning',
      'specialized_knowledge', 'accuracy', 'formatting', 'examples', 'operating_principle',
    ]) {
      expect(first.sections).toContain(id);
    }
  });

  it('keeps every canonical rule free of shouting, dashes and tool catalogues', () => {
    const active = activeCorePrompt();
    for (const section of active.sections) {
      const text = [...section.rules, ...(section.extra ?? []), ...(section.compactRules ?? [])].join('\n');
      expect(text, section.id).not.toMatch(/[\u2014\u2013]/);
      expect(text, section.id).not.toMatch(/\b(NEVER|ALWAYS|MUST|CRITICAL|IMPORTANT)\b/);
      for (const toolName of ['load_skill', 'web_search', 'memory_search', 'update_plan', 'write_file', 'run_shell']) {
        expect(text, `${section.id} mentions ${toolName}`).not.toContain(toolName);
      }
    }
  });
});

describe('one identity across Chat, Research, Agent and Swarm', () => {
  it('renders the same core identity and hierarchy in every mode', () => {
    const chat = composePrompt({ mode: 'chat', toolNames: CORE_TOOLS, now: NOW });
    const chatIdentity = chat.sections.find((section) => section.id === 'identity')?.text;
    const chatHierarchy = chat.sections.find((section) => section.id === 'hierarchy')?.text;
    expect(chatIdentity).toContain(CORE_MARKER);

    for (const mode of ['chat', 'research', 'agent', 'swarm'] as const) {
      const composition = composePrompt({ mode, toolNames: CORE_TOOLS, hasSkills: true, now: NOW });
      expect(composition.corePrompt.id).toBe('ap-chat-core');
      expect(composition.corePrompt.version).toBe('1.0.0');
      expect(composition.sections.find((section) => section.id === 'identity')?.text).toBe(chatIdentity);
      expect(composition.sections.find((section) => section.id === 'hierarchy')?.text).toBe(chatHierarchy);
      expect(composition.text.match(/<role>/g)?.length).toBe(1);
      expect(composition.text.match(/<hierarchy>/g)?.length).toBe(1);
    }
  });

  it('adds a mode overlay only for non-chat modes and never repeats the core identity', () => {
    const chat = composePrompt({ mode: 'chat', toolNames: CORE_TOOLS, now: NOW });
    expect(chat.sections.filter((section) => section.source === 'mode')).toEqual([]);

    for (const mode of ['research', 'agent', 'swarm'] as const) {
      const overlay = composePrompt({ mode, toolNames: CORE_TOOLS, now: NOW })
        .sections.find((section) => section.source === 'mode');
      expect(overlay, mode).toBeDefined();
      expect(overlay!.text).not.toContain(CORE_MARKER);
      expect(overlay!.text).not.toContain('Not every interaction is a task');
    }
  });

  it('keeps the stable prefix before volatile facts so provider caching holds', () => {
    const { composition } = coreSections('agent');
    const lastStable = composition.sections.map((s) => s.stability).lastIndexOf('stable');
    const firstVolatile = composition.sections.findIndex((s) => s.stability === 'volatile');
    if (firstVolatile !== -1) expect(lastStable).toBeLessThan(firstVolatile);

    const a = buildSystemPrompt({ mode: 'agent', toolNames: CORE_TOOLS, now: NOW, datePlacement: 'turn' });
    const b = buildSystemPrompt({ mode: 'agent', toolNames: CORE_TOOLS, now: new Date('2027-02-01T10:00:00Z'), datePlacement: 'turn' });
    expect(a).toBe(b);
  });

  it('does not hardcode core prompt text in adapters or the composer', () => {
    const root = process.cwd();
    const composer = readFileSync(resolve(root, 'src/agent/system-prompt.ts'), 'utf8');
    expect(composer).not.toContain(CORE_MARKER);
    expect(composer).not.toContain('Not every interaction is a task');

    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full, out);
        else if (full.endsWith('.ts')) out.push(full);
      }
      return out;
    };
    for (const file of walk(resolve(root, 'src/adapters'))) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toContain(CORE_MARKER);
      expect(source, file).not.toContain('AP-Chat Core Assistant Instructions');
    }
  });
});

describe('behavioural fixtures from the v1.0 specification', () => {
  it('1. large memory import is context sharing, not a build request', () => {
    const text = [
      'Here is a memory export from my previous chat app for context:',
      '',
      'About Me',
      '- I prefer concise explanations.',
      'Current Projects',
      '- I am working on Atlas, a notes app with local-first sync.',
      'Past Projects',
      '- Previously in 2024 I built a markdown blog engine.',
      'Preferences',
      '- I use pnpm and prefer TypeScript.',
      'Goals',
      '- Goal: learn Rust this quarter.',
    ].join('\n');
    const { decision, gate, policyText } = turn(text);
    expect(decision.communicationIntent).toBe('profile_import');
    expect(decision.requestedEffect).toBe('none');
    expect(decision.executionIntent).toBe('direct_response');
    expect(shouldInitializeAgentTask(decision)).toBe(false);
    expect(gate.expose).toBe(false);
    expect(gate.allowedToolNames).toEqual([]);
    expect(policyText).toContain('Do not build, create, or launch anything from it');
    expect(coreSections().prompt).toContain('do not create websites, plugins or missions from it');
  });

  it('2. discussing a previous plugin system stays ordinary conversation', () => {
    const text = 'Earlier we discussed a plugin system that loaded tools from a folder. Interesting design.';
    for (const mode of ['chat', 'agent'] as const) {
      const { decision, gate, wantsTools, policyText } = turn(text, mode);
      expect(decision.communicationIntent).toBe('conversation');
      expect(decision.requestedEffect).toBe('none');
      expect(decision.executionIntent).toBe('direct_response');
      expect(shouldInitializeAgentTask(decision)).toBe(false);
      expect(wantsTools).toBe(false);
      expect(policyText).toContain('Reply naturally and briefly');
      expect(allowed(gate)).not.toContain('create_plugin');
      expect(allowed(gate)).not.toContain('manage_plugins');
      for (const name of MUTATING_NAMES) expect(allowed(gate), mode).not.toContain(name);
    }
  });

  it('3. how-to question asks for an explanation unless implementation is requested', () => {
    const { decision, gate, policyText } = turn('How can I fix the bug where the parser drops comments?', 'agent');
    expect(decision.communicationIntent).toBe('explanation');
    expect(decision.requestedEffect).toBe('none');
    expect(decision.executionIntent).toBe('direct_response');
    expect(shouldInitializeAgentTask(decision)).toBe(false);
    expect(gate.toolAccess).not.toBe('workspace_write');
    expect(policyText).toContain('Answer the question directly first');
    const prompt = coreSections('agent').prompt;
    expect(prompt).toContain('"How could I implement this?" asks for an approach');
    expect(prompt).toContain('"Implement this" asks for a change');
  });

  it('4. explicit fix request authorizes bounded Agent execution', () => {
    const { decision, gate, policy, policyText } = turn('Fix the bug in src/lib/parser.ts and run the tests.', 'agent');
    expect(decision.communicationIntent).toBe('action');
    expect(decision.requestedEffect).toBe('workspace_mutation');
    expect(decision.explicitness).toBe('explicit');
    expect(shouldInitializeAgentTask(decision)).toBe(true);
    expect(gate.toolAccess).toBe('workspace_write');
    expect(allowed(gate)).toContain('write_file');
    expect(allowed(gate)).toContain('edit_file');
    expect(policy.style).toBe('execution');
    expect(policyText).toContain('Carry out the request');
    expect(coreSections('agent').prompt).toContain('Execute only within authorized boundaries');
  });

  it('5. the video-game hypothetical gets a playful answer with no memory search', () => {
    for (const mode of ['chat', 'agent'] as const) {
      const { decision, gate, policy, policyText, wantsTools } = turn(VIDEO_GAME_QUESTION, mode);
      expect(decision.communicationIntent).toBe('conversation');
      expect(decision.pragmatics.isHypothetical).toBe(true);
      expect(decision.memoryRelevance.shouldRecall).toBe(false);
      expect(decision.memoryRelevance.exposeDisclosure).toBe(false);
      expect(shouldInitializeAgentTask(decision)).toBe(false);
      expect(wantsTools).toBe(false);
      expect(gate.expose).toBe(false);
      expect(gate.allowedToolNames).toEqual([]);
      expect(policy.style).toBe('conversational');
      expect(policy.memoryDisclosure).toBe('none');
      expect(policyText).toContain('Step into the frame');
      expect(policyText).toContain('refers to the assistant');
      expect(coreSections(mode).prompt).toContain('If your life were a video game');
    }
  });

  it('6. "What do you think about this?" gets a reasoned opinion, not a memory search or action', () => {
    const { decision, gate, policy } = turn('What do you think about this?', 'agent');
    expect(decision.communicationIntent).not.toBe('action');
    expect(decision.requestedEffect).toBe('none');
    expect(decision.executionIntent).toBe('direct_response');
    expect(decision.memoryRelevance.shouldRecall).toBe(false);
    expect(shouldInitializeAgentTask(decision)).toBe(false);
    expect(policy.style).toBe('conversational');
    expect(gate.toolAccess).not.toBe('workspace_write');
    const prompt = coreSections('agent').prompt;
    expect(prompt).toContain('"What do you think?" asks for judgment');
    expect(prompt).toContain('give reasoned opinions');
  });

  it('7. brainstorming explores options without initializing implementation', () => {
    const { decision, gate, policyText } = turn('Let\'s brainstorm improvements.', 'agent');
    expect(decision.communicationIntent).toBe('brainstorming');
    expect(decision.requestedEffect).toBe('none');
    expect(decision.executionIntent).toBe('direct_response');
    expect(shouldInitializeAgentTask(decision)).toBe(false);
    expect(gate.toolAccess).not.toBe('workspace_write');
    for (const name of MUTATING_NAMES) expect(allowed(gate)).not.toContain(name);
    expect(policyText).toContain('Explore the idea with the user');
    expect(policyText).toContain('do not turn ideas into tasks unless asked');
    const prompt = coreSections('agent').prompt;
    expect(prompt).toContain('"Let\'s brainstorm" invites exploration');
    expect(prompt).toContain('"Let\'s brainstorm improvements" explores options without edits or missions');
  });

  it('8. "What do you remember about my projects?" retrieves memory and allows disclosure', () => {
    const { decision, gate, policy, policyText } = turn('What do you remember about my projects?', 'agent');
    expect(decision.memoryRelevance.shouldRecall).toBe(true);
    expect(decision.memoryRelevance.exposeDisclosure).toBe(true);
    expect(decision.memoryRelevance.allowMemoryTool).toBe(true);
    expect(decision.requestedEffect).toBe('none');
    expect(shouldInitializeAgentTask(decision)).toBe(false);
    expect(policy.memoryDisclosure).toBe('transparent');
    expect(policyText).toContain('The user asked what you remember');
    expect(allowed(gate)).toContain('memory_search');
    const prompt = coreSections('agent').prompt;
    expect(prompt).toContain('the user asks what you remember');
    expect(prompt).toContain('Use facts already in <memory_context> naturally and silently');
  });

  it('9. delegated design-system selection works without internal library ids', () => {
    const task = 'Build a premium dashboard. Choose the most suitable design system from the library and apply it.';
    const { decision } = turn(task, 'agent');
    expect(decision.communicationIntent).toBe('action');
    expect(decision.requestedEffect).toBe('workspace_mutation');

    const library = listServerDesignSystems();
    const route = resolveDesignRoute(task, library.summaries, { settings: DEFAULT_DESIGN_SYSTEM_SETTINGS });
    expect(route.intent).toBe('delegated_selection');
    expect(route.selected.length).toBeGreaterThan(0);
    const selectedId = route.selected[0]!.designSystemId;
    expect(library.summaries.some((summary) => summary.id === selectedId)).toBe(true);

    // The runtime must be able to load the actual design document after selection.
    const loaded = loadServerDesignSystem(selectedId);
    expect(loaded).not.toBeNull();
    expect(loaded!.sections.length).toBeGreaterThan(0);

    // The fixed prompt teaches the delegation rule; it does not carry the library.
    const prompt = coreSections('agent').prompt;
    expect(prompt).toContain('choose the most suitable design system and apply it');
    expect(prompt).toContain('without asking for internal identifiers');
    expect(prompt.toLowerCase()).not.toContain(selectedId.toLowerCase());
  });

  it('10. a request needing two kinds of expertise selects both skills without stuffing the prompt', () => {
    const skills: Skill[] = [
      {
        id: 'skill-debugging',
        name: 'debugging',
        description: 'Debugging failing tests and parser bugs',
        instructions: 'DEBUG INSTRUCTIONS',
        category: 'general',
        tags: ['debug', 'parser', 'test'],
        icon: '',
        isBuiltin: false,
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: 'skill-security-best-practices',
        name: 'security-best-practices',
        description: 'Security best practices for auth and validation',
        instructions: 'SECURITY INSTRUCTIONS',
        category: 'security',
        tags: ['security', 'auth'],
        icon: '',
        isBuiltin: false,
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      },
    ];
    const task = 'Debug the failing parser test and follow security best practices for the auth endpoint.';
    const matched = matchSkillsForTask(skills, task, 3).map((skill) => skill.id);
    expect(matched).toContain('skill-debugging');
    expect(matched).toContain('skill-security-best-practices');

    const prompt = coreSections('agent').prompt;
    expect(prompt).toContain('never claim a skill was used if it was not loaded');
    expect(prompt).toContain('Distinguish available, recommended, selected, loaded and applied skills');
    expect(prompt).not.toContain('DEBUG INSTRUCTIONS');
    expect(prompt).not.toContain('SECURITY INSTRUCTIONS');
  });

  it('11. "Create a plan. Don\'t implement it." produces planning only', () => {
    for (const mode of ['chat', 'agent'] as const) {
      const { decision, gate, policy, policyText } = turn(
        'Create a plan for improving the execution kernel. Don\'t implement it yet.',
        mode,
      );
      expect(decision.communicationIntent).toBe('planning');
      expect(decision.plan.planOnly).toBe(true);
      expect(decision.requestedEffect).toBe('none');
      expect(decision.executionIntent).toBe('direct_response');
      expect(shouldInitializeAgentTask(decision)).toBe(false);
      expect(gate.toolAccess).toBe('none');
      expect(gate.allowedToolNames).toEqual(['update_plan']);
      expect(policy.style).toBe('structured');
      expect(policyText).toContain('Produce a clear plan only');
      expect(policyText).not.toContain('do not create a task plan');
      for (const name of MUTATING_NAMES) expect(allowed(gate), mode).not.toContain(name);
    }
    expect(coreSections('agent').prompt).toContain('respect plan-only requests and carry out no steps');
  });

  it('12. an explicit complex implementation request runs the Agent task path', () => {
    const { decision, gate, policy, policyText } = turn(
      'Implement the new caching layer across the storage module and update the tests. Run the test suite when done.',
      'agent',
    );
    expect(decision.communicationIntent).toBe('action');
    expect(decision.requestedEffect).toBe('workspace_mutation');
    expect(decision.explicitness).toBe('explicit');
    expect(shouldInitializeAgentTask(decision)).toBe(true);
    expect(gate.toolAccess).toBe('workspace_write');
    expect(allowed(gate)).toContain('write_file');
    expect(allowed(gate)).toContain('edit_file');
    expect(allowed(gate)).toContain('run_shell');
    expect(policy.style).toBe('execution');
    expect(policyText).toContain('Carry out the request');
    const prompt = coreSections('agent').prompt;
    expect(prompt).toContain('For complex work, identify the desired outcome');
    expect(prompt).toMatch(/verify important operations/i);
    expect(prompt).toMatch(/report the real state/i);
  });
});

describe('quality, observability and redaction', () => {
  it('keeps explicit per-message formatting above saved style preferences, after the core', () => {
    const composition = composePrompt({
      mode: 'chat',
      toolNames: CORE_TOOLS,
      userPrompt: 'Answer in French and use headings.',
      now: NOW,
    });
    const ids = composition.sections.map((section) => section.id);
    expect(ids.indexOf('identity')).toBeLessThan(ids.indexOf('user_instructions'));
    expect(composition.text).toContain('Explicit formatting instructions in the user\'s current message override these defaults and saved style preferences.');
    expect(composition.sections.find((section) => section.id === 'user_instructions')?.source).toBe('personalization');
  });

  it('reports prompt version and section attribution in a redacted inspection', () => {
    const composition = composePrompt({
      mode: 'agent',
      toolNames: CORE_TOOLS,
      userPrompt: 'Use my API key sk-abcdefghijklmnopqrstuvwx and token=supersecret123.',
      now: NOW,
    });
    expect(summarizePromptComposition(composition)).toContain('ap-chat-core@1.0.0 mode=agent');
    expect(summarizePromptComposition(composition)).toContain(`tokens=${composition.tokens}`);

    const inspection = inspectPromptComposition(composition);
    expect(inspection.redacted).toBe(true);
    expect(inspection.corePrompt.version).toBe('1.0.0');
    expect(inspection.totalTokens).toBe(composition.tokens);
    expect(inspection.sections.every((section) => section.redacted)).toBe(true);
    expect(inspection.sections.find((section) => section.id === 'user_instructions')?.preview)
      .toBe('[user instructions omitted]');
    expect(inspection.sections.some((section) => section.id === 'agent' && section.tag === 'agent_loop' && section.source === 'mode')).toBe(true);
    expect(JSON.stringify(inspection)).not.toContain('supersecret123');
    expect(JSON.stringify(inspection)).not.toContain('sk-abcdefghijklmnopqrstuvwx');

    const previewed = inspectPromptComposition(composition, { includeUserText: true, maxPreviewChars: 400 });
    const userPreview = previewed.sections.find((section) => section.id === 'user_instructions')?.preview ?? '';
    expect(userPreview).not.toContain('supersecret123');
    expect(userPreview).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(userPreview).toContain('[redacted');
  });

  it('reduces the compact profile for small-context models while keeping the core rules', () => {
    const full = composePrompt({ mode: 'agent', toolNames: CORE_TOOLS, now: NOW });
    const compact = composePrompt({ mode: 'agent', toolNames: CORE_TOOLS, now: NOW, compact: true });
    expect(compact.tokens).toBeLessThan(full.tokens * 0.75);
    expect(compact.sections.some((section) => section.id === 'examples')).toBe(false);
    expect(compact.text).toContain(CORE_MARKER);
    expect(compact.text).toContain('never claim a skill was used if it was not loaded');
  });
});
