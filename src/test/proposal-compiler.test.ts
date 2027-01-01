import { describe, expect, it } from 'vitest';
import {
  compileProposal,
  parseSelectResponse,
  renderSelectProtocol,
} from '../agent/proposal';
import { candidateTable, candidateTableFromDefinitions, resolveCapabilities } from '../tools/capability-resolver';
import { selectTools } from '../tools/registry';
import type { ToolDefinition } from '../types/tools';

function setup(intent = 'search the web for current prices') {
  const eligibility = { webSearchEnabled: true, sandboxEnabled: true, memoryEnabled: true } as const;
  const selection = selectTools(eligibility);
  const resolved = resolveCapabilities({ intent, eligibility, limit: 6 });
  return {
    availableTools: selection.definitions as ToolDefinition[],
    table: candidateTable(resolved),
    resolved,
  };
}

describe('proposal compiler', () => {
  it('binds a candidate id to the offered contract', () => {
    const { availableTools, table, resolved } = setup();
    const candidate = resolved.candidates[0];
    const { proposal, diagnostics } = compileProposal({
      calls: [{ candidateId: candidate.candidateId, arguments: { query: 'cpu prices' } }],
      table,
      availableTools,
    });
    expect(diagnostics).toEqual([]);
    expect(proposal.type).toBe('INVOKE');
    if (proposal.type !== 'INVOKE') return;
    expect(proposal.toolName).toBe(candidate.toolName);
    expect(proposal.candidateId).toBe(candidate.candidateId);
    expect(proposal.contractHash).toBe(candidate.contractHash);
    expect(proposal.toolCall.status).toBe('executing');
  });

  it('rejects a capability that was never offered instead of resolving it', () => {
    const { availableTools, table } = setup();
    const { proposal, diagnostics } = compileProposal({
      calls: [{ candidateId: 'c99', arguments: {} }],
      table,
      availableTools,
    });
    expect(proposal.type).toBe('ABSTAIN');
    expect(diagnostics[0]?.code).toBe('WRONG_TOOL');
  });

  it('refuses a tool name outside the authorized set (no invented identity)', () => {
    const { availableTools, table } = setup();
    const { proposal, diagnostics } = compileProposal({
      calls: [{ toolName: 'wire_transfer', arguments: { amount: 10 } }],
      table,
      availableTools,
    });
    expect(proposal.type).toBe('ABSTAIN');
    expect(diagnostics[0]?.code).toBe('WRONG_TOOL');
    expect(proposal.type === 'ABSTAIN' && proposal.reason).toContain('not available');
  });

  it('asks for the missing field instead of inventing a user fact', () => {
    const { availableTools, table } = setup('write a file');
    const { proposal, diagnostics } = compileProposal({
      calls: [{ toolName: 'write_file', arguments: { path: 'notes.txt' } }],
      table,
      availableTools,
    });
    expect(proposal.type).toBe('CLARIFY');
    if (proposal.type !== 'CLARIFY') return;
    expect(proposal.missingFields).toContain('content');
    expect(diagnostics[0]?.code).toBe('MISSING_ARGUMENT');
  });

  it('records a deterministic repair with its rule and parser version', () => {
    const { availableTools, table } = setup('write a file');
    const { proposal } = compileProposal({
      calls: [{ toolName: 'write_file', rawArguments: '{"path":"notes.txt","content":"hi",}' }],
      table,
      availableTools,
    });
    expect(proposal.type).toBe('INVOKE');
    if (proposal.type !== 'INVOKE') return;
    expect(proposal.repairs.length).toBeGreaterThan(0);
    for (const repair of proposal.repairs) {
      expect(repair.parserVersion).toBe('proposal-compiler/1');
      expect(repair.rule.length).toBeGreaterThan(0);
      expect(repair.repairType.length).toBeGreaterThan(0);
    }
  });

  it('does not silently retype a sensitive write argument', () => {
    const { availableTools, table } = setup('write a file');
    const { proposal } = compileProposal({
      calls: [{ toolName: 'write_file', arguments: { path: 42, content: 'hi' } }],
      table,
      availableTools,
    });
    // Either the meaning-changing coercion is refused outright, or the exact
    // value is sent back for confirmation. It must never be dispatched.
    expect(proposal.type).not.toBe('INVOKE');
    if (proposal.type === 'CLARIFY') {
      expect(proposal.missingFields).toContain('path');
    }
  });

  it('passes prose through as an answer', () => {
    const { availableTools, table } = setup();
    const { proposal } = compileProposal({
      text: 'The answer is 42.',
      table,
      availableTools,
    });
    expect(proposal).toEqual({ type: 'ANSWER', content: 'The answer is 42.' });
  });

  it('treats an empty response as abstention, not an answer', () => {
    const { availableTools, table } = setup();
    const { proposal } = compileProposal({ text: '   ', table, availableTools });
    expect(proposal.type).toBe('ABSTAIN');
  });

  it('refuses a multi-call proposal rather than dropping calls', () => {
    const { availableTools, table } = setup();
    const { proposal } = compileProposal({
      calls: [
        { toolName: 'web_search', arguments: { query: 'a' } },
        { toolName: 'web_search', arguments: { query: 'b' } },
      ],
      table,
      availableTools,
    });
    expect(proposal.type).toBe('ABSTAIN');
    expect(proposal.type === 'ABSTAIN' && proposal.reason).toContain('Multiple tool calls');
  });

  it('executes a fallback-protocol block only when the tool is authorized', () => {
    const { availableTools, table } = setup();
    const text = '<<CALL_TOOL name="web_search">>\n{"query":"rust async"}\n<<END_CALL>>';
    const allowed = compileProposal({ text, table, availableTools });
    expect(allowed.proposal.type).toBe('INVOKE');

    const denied = compileProposal({
      text: '<<CALL_TOOL name="wire_transfer">>\n{"amount":10}\n<<END_CALL>>',
      table,
      availableTools,
    });
    expect(denied.proposal.type).toBe('ABSTAIN');
  });

  it('round-trips the weak-model select protocol', () => {
    const { availableTools, table } = setup();
    const menu = renderSelectProtocol(table, 'L0');
    expect(menu).toContain('CHOOSE <id>');
    const parsed = parseSelectResponse('CHOOSE c1 {"query":"cpu prices"}', table);
    expect(parsed?.[0]?.candidateId).toBe('c1');
    const { proposal } = compileProposal({ calls: parsed ?? [], table, availableTools });
    expect(proposal.type).toBe('INVOKE');

    expect(parseSelectResponse('CHOOSE none', table)).toEqual([]);
    expect(parseSelectResponse('I will just answer.', table)).toBeNull();
  });
});

describe('proposal compiler — name normalization', () => {
  /*
   * The compiler replaced the pre-existing validator on the fallback path, and
   * that validator resolved casing, snake_case and known aliases. These cases
   * are the ones a weak model actually emits; exact-match-only identity would
   * reject every one of them as WRONG_TOOL.
   */
  function fullTable() {
    const selection = selectTools({ webSearchEnabled: true, sandboxEnabled: true, memoryEnabled: true });
    const availableTools = selection.definitions as ToolDefinition[];
    return { availableTools, table: candidateTableFromDefinitions(availableTools) };
  }

  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['bash', { command: 'ls' }, 'run_shell'],
    ['Bash', { command: 'ls' }, 'run_shell'],
    ['Run_Shell', { command: 'ls' }, 'run_shell'],
    ['cat', { path: 'notes.txt' }, 'read_file'],
    ['Read_File', { path: 'notes.txt' }, 'read_file'],
    ['Web_Search', { query: 'cpu prices' }, 'web_search'],
    ['search_web', { query: 'cpu prices' }, 'web_search'],
    ['web_serch', { query: 'cpu prices' }, 'web_search'],
  ];

  it('resolves the aliases, casing and near-misses the old validator accepted', () => {
    const { availableTools, table } = fullTable();
    for (const [emitted, args, expected] of cases) {
      const { proposal } = compileProposal({
        calls: [{ toolName: emitted, arguments: args }],
        table,
        availableTools,
      });
      expect(proposal.type, `${emitted} should compile`).toBe('INVOKE');
      if (proposal.type !== 'INVOKE') continue;
      expect(proposal.toolName, `${emitted} should resolve`).toBe(expected);
      expect(proposal.repairs.some((repair) => repair.repairType.startsWith('resolved_tool_'))).toBe(true);
    }
  });

  it('only resolves an alias onto a capability the turn offered', () => {
    const { availableTools } = fullTable();
    const webOnly = availableTools.filter((tool) => tool.name === 'web_search');
    const { proposal, diagnostics } = compileProposal({
      calls: [{ toolName: 'bash', arguments: { command: 'ls' } }],
      table: candidateTableFromDefinitions(webOnly),
      availableTools,
    });
    expect(proposal.type).toBe('ABSTAIN');
    expect(diagnostics[0]?.code).toBe('WRONG_TOOL');
  });

  it('still refuses a name with no eligible resolution', () => {
    const { availableTools, table } = fullTable();
    const { proposal, diagnostics } = compileProposal({
      calls: [{ toolName: 'wire_transfer', arguments: { amount: 10 } }],
      table,
      availableTools,
    });
    expect(proposal.type).toBe('ABSTAIN');
    expect(diagnostics[0]?.code).toBe('WRONG_TOOL');
  });
});
