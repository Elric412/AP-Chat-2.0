import { formatMemoryBlock, isMemoryKind, isMemoryScope, type MemoryEngine } from './engine';
import { isMemoryLearningEnabled } from './capability';

export interface MemoryToolResult {
  output: string;
  isError: boolean;
}

const MEMORY_TOOLS = new Set(['memory_search', 'memory_write', 'memory_usage', 'memory_prune']);

export async function executeMemoryTool(
  engine: MemoryEngine,
  toolName: string,
  args: Record<string, unknown>,
  tag?: string,
): Promise<MemoryToolResult | null> {
  const userId = tag?.startsWith('user:') ? tag.slice(5) : undefined;
  if (MEMORY_TOOLS.has(toolName) && !isMemoryLearningEnabled(userId)) {
    return { output: 'Memory & Learning is off for this user; nothing was read or changed.', isError: false };
  }
  if (toolName === 'memory_search') {
    const query = String(args.query ?? '').trim();
    if (!query) return { output: 'memory_search requires a non-empty "query".', isError: true };
    const requested = Number(args.limit);
    const limit = Number.isFinite(requested) ? Math.min(25, Math.max(1, Math.trunc(requested))) : 8;
    const records = await engine.recall({ text: query, limit, tag });
    return {
      output: records.length > 0 ? formatMemoryBlock(records, 4000) : 'No matching memories.',
      isError: false,
    };
  }

  if (toolName === 'memory_write') {
    const content = String(args.content ?? '').trim();
    if (!content) return { output: 'memory_write requires non-empty "content".', isError: true };
    const record = await engine.remember({
      content,
      ...(isMemoryKind(args.kind) ? { kind: args.kind } : {}),
      ...(isMemoryScope(args.scope) ? { scope: args.scope } : {}),
      tags: tag ? [tag] : [],
    });
    return {
      output: `Remembered (${record.scope}/${record.kind}): ${record.content}`,
      isError: false,
    };
  }

  if (toolName === 'memory_usage') {
    const usage = await engine.getUsage();
    const output = [
      'Memory Usage Summary:',
      `- Total Records: ${usage.totalRecords} (${usage.totalBytes.toLocaleString()} bytes, ~${usage.estimatedTokens.toLocaleString()} tokens)`,
      `- Average Salience: ${(usage.averageSalience * 100).toFixed(0)}%`,
      `- Stale Records: ${usage.staleCount}`,
      `- By Scope: Semantic=${usage.byScope.semantic.count}, Episodic=${usage.byScope.episodic.count}, Working=${usage.byScope.working.count}`,
      `- By Kind: Preference=${usage.byKind.preference}, Fact=${usage.byKind.fact}, Summary=${usage.byKind.summary}, Result=${usage.byKind.result}, ToolOutput=${usage.byKind.tool_output}`,
    ].join('\n');
    return { output, isError: false };
  }

  if (toolName === 'memory_prune') {
    const minSalience = typeof args.minSalience === 'number' ? args.minSalience : undefined;
    const maxAgeDays = typeof args.maxAgeDays === 'number' ? args.maxAgeDays : undefined;
    const evictWorking = args.evictWorking === true;
    const result = await engine.prune({ minSalience, maxAgeDays, evictWorking, tag });
    return {
      output: `Pruned ${result.prunedCount} records (freed ${result.freedChars.toLocaleString()} chars). ${result.remainingCount} records remaining.`,
      isError: false,
    };
  }

  return null;
}
