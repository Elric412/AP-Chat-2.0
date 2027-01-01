/**
 * Prompt composition inspector (development tooling).
 *
 * Prints a redacted, section-attributed view of the system prompt one request
 * would receive, plus how the selected provider would serialize instructions
 * on the wire. It never prints the raw prompt, user instructions or secrets.
 *
 * Usage:
 *   npx tsx scripts/inspect-prompt.ts [options]
 *
 * Options:
 *   --mode chat|agent|research|swarm   Interaction mode (default: agent)
 *   --compact                          Use the compact core profile
 *   --provider <id>                    Provider for wire delivery (default: openai)
 *   --tools a,b,c                      Explicit tool names; default derives them
 *                                      from the mode and switches
 *   --user-instructions "..."          Saved user instructions to include
 *   --core <id@version>                Evaluation-only core prompt version
 *   --json                             Machine-readable output
 *   --help                             Show this text
 */
import {
  buildSystemPrompt,
  composePrompt,
  type PromptMode,
} from '../src/agent/system-prompt';
import {
  inspectPromptComposition,
  summarizePromptComposition,
} from '../src/prompts/composition';
import {
  describeInstructionDelivery,
  instructionPlanFor,
} from '../src/adapters/system-instructions';
import { activeCorePrompt, corePromptMetadata } from '../src/prompts/core';
import { selectTools } from '../src/tools/registry';
import type { ProviderId } from '../src/types/models';

const MODES: readonly PromptMode[] = ['chat', 'agent', 'research', 'swarm'];

interface Options {
  mode: PromptMode;
  compact: boolean;
  provider: string;
  tools?: string[];
  userInstructions?: string;
  core?: string;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { mode: 'agent', compact: false, provider: 'openai', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--compact') options.compact = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--mode') {
      const mode = next();
      if (!MODES.includes(mode as PromptMode)) throw new Error(`Unknown mode: ${mode}`);
      options.mode = mode as PromptMode;
    } else if (arg === '--provider') options.provider = next();
    else if (arg === '--tools') {
      options.tools = next().split(',').map((name) => name.trim()).filter((name) => name.length > 0);
    } else if (arg === '--user-instructions') options.userInstructions = next();
    else if (arg === '--core') options.core = next();
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function defaultTools(mode: PromptMode): string[] {
  return selectTools({
    webSearchEnabled: mode === 'agent' || mode === 'research',
    sandboxEnabled: mode === 'agent',
    memoryEnabled: true,
  }).definitions.map((definition) => definition.name);
}

function printHelp(): void {
  process.stdout.write(
    [
      'Prompt composition inspector',
      '',
      'Usage: npx tsx scripts/inspect-prompt.ts [--mode chat|agent|research|swarm]',
      '         [--compact] [--provider openai|anthropic|google|mistral|cohere]',
      '         [--tools a,b,c] [--user-instructions "text"] [--core ap-chat-core@1.0.0] [--json]',
      '',
      'Output is redacted: user instructions are omitted by default and credential',
      'patterns are masked. No raw prompt text is printed.',
      '',
    ].join('\n'),
  );
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }

  const toolNames = options.tools ?? defaultTools(options.mode);
  const composition = composePrompt({
    mode: options.mode,
    toolNames,
    hasSkills: toolNames.includes('load_skill'),
    userPrompt: options.userInstructions,
    corePromptVersion: options.core,
    compact: options.compact,
    now: new Date(),
  });
  const inspection = inspectPromptComposition(composition);
  const delivery = describeInstructionDelivery(options.provider, composition.text);
  const plan = instructionPlanFor(options.provider);
  const core = composition.corePrompt;

  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      summary: summarizePromptComposition(composition),
      corePrompt: core,
      coreRegistry: corePromptMetadata(activeCorePrompt()),
      mode: options.mode,
      wire: {
        providerId: delivery.providerId,
        field: delivery.field,
        role: delivery.role,
        chars: delivery.chars,
        tokens: delivery.tokens,
        transformed: delivery.transformed,
        dropped: delivery.dropped,
        compatibility: delivery.compatibility,
        plan,
      },
      inspection,
    }, null, 2)}\n`);
    return 0;
  }

  const lines: string[] = [];
  lines.push(`Core prompt: ${core.id}@${core.version} (${core.status}) hash=${core.hash}`);
  lines.push(`Mode: ${composition.mode}${composition.compact ? ' (compact)' : ''}`);
  lines.push(`Wire: provider=${options.provider} field=${delivery.field} role=${delivery.role}`
    + ` tokens=${delivery.tokens} transformed=${delivery.transformed} dropped=${delivery.dropped}`);
  lines.push(`Compatibility: ${delivery.compatibility}`);
  lines.push(`Total: ${inspection.totalTokens} tokens across ${inspection.sections.length} sections`);
  lines.push('');
  lines.push('Sections:');
  for (const section of inspection.sections) {
    lines.push(
      `- ${section.id} [${section.source}/${section.trust}/${section.stability}]`
      + ` ~${section.tokens}tok ${section.chars}ch: ${section.preview}`,
    );
  }
  if (toolNames.length > 0) {
    lines.push('');
    lines.push(`Available tools for this turn (${toolNames.length}): ${toolNames.join(', ')}`);
  }
  lines.push('');
  lines.push('User and runtime layers (memory, skills, history, tool results) are attached to the');
  lines.push('request by the runtime and are not rendered here. Raw prompt text is not printed.');
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`inspect-prompt: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
