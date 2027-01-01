// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  parseAndRepairJson,
  repairJsonString,
  stripMarkdownFences,
  extractJsonSubstring,
} from '../agent/json-repair';
import {
  resolveToolName,
  unwrapArgumentContainers,
  normalizeArgumentKeys,
  coerceScalar,
  validateToolArguments,
  normalizeAndValidateToolCall,
  levenshtein,
  type JsonSchema,
} from '../agent/validate';
import { parseFallbackToolCall, renderFallbackToolInstructions } from '../agent/fallback';
import type { ToolDefinition } from '../types/tools';
import type { AgentRunRequest } from '../agent/types';
import { runAgent } from '../agent/runner';
import { runSwarmTool } from '../swarm/tools/tool-runner';
import type { SwarmToolCall, SwarmToolContext } from '../types/swarm/tools';

const SAMPLE_TOOLS: ToolDefinition[] = [
  {
    name: 'run_code',
    description: 'Execute code in Python or JavaScript.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          enum: ['python', 'javascript', 'typescript'],
          description: 'Programming language',
        },
        code: {
          type: 'string',
          description: 'The code to execute',
        },
      },
      required: ['language', 'code'],
    },
  },
  {
    name: 'run_shell',
    description: 'Execute a POSIX shell command.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command line',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'install_package',
    description: 'Install Python packages.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        packages: {
          type: 'array',
          items: { type: 'string' },
          description: 'Names of packages to install',
        },
      },
      required: ['packages'],
    },
  },
  {
    name: 'read_file',
    description: 'Read contents of a file.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path of the file',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path of the file',
        },
        content: {
          type: 'string',
          description: 'File content',
        },
        mimeType: {
          type: 'string',
          description: 'MIME type of file',
        },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'web_search',
    description: 'Search the web for information.',
    requiresApproval: false,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query',
        },
      },
      required: ['query'],
    },
  },
];

describe('JSON Repair Utility (json-repair.ts)', () => {
  it('strips markdown code fences', () => {
    const raw = '```json\n{"key": "value"}\n```';
    expect(stripMarkdownFences(raw)).toBe('{"key": "value"}');
  });

  it('extracts JSON objects embedded in prose', () => {
    const raw = 'Here is the tool call you requested:\n{"command": "ls -la"}\nPlease run it.';
    expect(extractJsonSubstring(raw)).toBe('{"command": "ls -la"}');
  });

  it('repairs trailing commas in objects and arrays', () => {
    const raw = '{"a": 1, "b": [2, 3,],}';
    const { repaired } = repairJsonString(raw);
    expect(JSON.parse(repaired)).toEqual({ a: 1, b: [2, 3] });
  });

  it('repairs single-quoted strings and keys', () => {
    const raw = "{'language': 'python', 'code': 'print(\"hello\")'}";
    const { repaired } = repairJsonString(raw);
    expect(JSON.parse(repaired)).toEqual({ language: 'python', code: 'print("hello")' });
  });

  it('repairs unquoted object keys', () => {
    const raw = '{ language: "python", code: "x = 1" }';
    const { repaired } = repairJsonString(raw);
    expect(JSON.parse(repaired)).toEqual({ language: 'python', code: 'x = 1' });
  });

  it('repairs Python literals True, False, None', () => {
    const raw = '{"active": True, "debug": False, "meta": None}';
    const { repaired } = repairJsonString(raw);
    expect(JSON.parse(repaired)).toEqual({ active: true, debug: false, meta: null });
  });

  it('strips JS / C comments', () => {
    const raw = '{\n  // Target command\n  "command": "uptime" /* inline comment */\n}';
    const { repaired } = repairJsonString(raw);
    expect(JSON.parse(repaired)).toEqual({ command: 'uptime' });
  });

  it('repairs missing commas between object members and array elements', () => {
    const members = repairJsonString('{"command": "ls"\n"cwd": "/tmp"}');
    expect(JSON.parse(members.repaired)).toEqual({ command: 'ls', cwd: '/tmp' });
    expect(members.repairs).toContain('inserted_missing_commas');

    const elements = repairJsonString('{"items": [{"a": 1} {"b": 2}]}');
    expect(JSON.parse(elements.repaired)).toEqual({ items: [{ a: 1 }, { b: 2 }] });
  });

  it('quotes bare string values while keeping literals and strings untouched', () => {
    const bare = repairJsonString('{"language": python, "code": "print(1)", "ok": true}');
    expect(JSON.parse(bare.repaired)).toEqual({ language: 'python', code: 'print(1)', ok: true });
    expect(bare.repairs.some((repair) => repair.startsWith('quoted_bare_value:python'))).toBe(true);

    // A placeholder-like sequence inside a real string is returned verbatim.
    const literal = repairJsonString('{"command": "printf \\"hi\\""}');
    expect(JSON.parse(literal.repaired)).toEqual({ command: 'printf "hi"' });
  });

  it('handles already valid JSON and objects cleanly in parseAndRepairJson', () => {
    const obj = { language: 'python', code: 'print(42)' };
    const res = parseAndRepairJson(obj);
    expect(res.success).toBe(true);
    expect(res.parsed).toEqual(obj);
    expect(res.isRepaired).toBe(false);
  });
});

describe('Tool Name Resolution (resolveToolName)', () => {
  it('matches exact tool names', () => {
    const res = resolveToolName('run_code', SAMPLE_TOOLS);
    expect(res.resolvedDef?.name).toBe('run_code');
    expect(res.repairs.length).toBe(0);
  });

  it('matches camelCase and prefixed tool names', () => {
    const res1 = resolveToolName('runCode', SAMPLE_TOOLS);
    expect(res1.resolvedDef?.name).toBe('run_code');

    const res2 = resolveToolName('functions.run_shell', SAMPLE_TOOLS);
    expect(res2.resolvedDef?.name).toBe('run_shell');

    const res3 = resolveToolName('tool_read_file', SAMPLE_TOOLS);
    expect(res3.resolvedDef?.name).toBe('read_file');
  });

  it('resolves semantic tool aliases', () => {
    const res1 = resolveToolName('python', SAMPLE_TOOLS);
    expect(res1.resolvedDef?.name).toBe('run_code');

    const res2 = resolveToolName('bash', SAMPLE_TOOLS);
    expect(res2.resolvedDef?.name).toBe('run_shell');

    const res3 = resolveToolName('pip', SAMPLE_TOOLS);
    expect(res3.resolvedDef?.name).toBe('install_package');

    const res4 = resolveToolName('search', SAMPLE_TOOLS);
    expect(res4.resolvedDef?.name).toBe('web_search');

    const res5 = resolveToolName('cat', SAMPLE_TOOLS);
    expect(res5.resolvedDef?.name).toBe('read_file');
  });

  it('resolves minor typos via fuzzy matching', () => {
    const res1 = resolveToolName('run_cod', SAMPLE_TOOLS);
    expect(res1.resolvedDef?.name).toBe('run_code');

    const res2 = resolveToolName('instal_package', SAMPLE_TOOLS);
    expect(res2.resolvedDef?.name).toBe('install_package');
  });

  it('rejects unknown or invalid tool names', () => {
    const res = resolveToolName('generate_image_3d', SAMPLE_TOOLS);
    expect(res.resolvedDef).toBeNull();
    expect(res.error).toContain('Unknown tool "generate_image_3d"');
  });
});

describe('Argument Unwrapping and Normalization (validate.ts)', () => {
  it('unwraps arguments, parameters, and input wrapper objects', () => {
    const raw1 = { arguments: { command: 'git status' } };
    expect(unwrapArgumentContainers(raw1).unwrapped).toEqual({ command: 'git status' });

    const raw2 = { parameters: { path: '/sandbox/test.py' } };
    expect(unwrapArgumentContainers(raw2).unwrapped).toEqual({ path: '/sandbox/test.py' });

    const raw3 = { input: { query: 'weather today' } };
    expect(unwrapArgumentContainers(raw3).unwrapped).toEqual({ query: 'weather today' });

    const raw4 = [{ command: 'ls -la' }];
    expect(unwrapArgumentContainers(raw4).unwrapped).toEqual({ command: 'ls -la' });
  });

  it('normalizes casing and argument synonyms', () => {
    const schema = SAMPLE_TOOLS.find((t) => t.name === 'run_code')!.parameters as JsonSchema;
    const raw = { Lang: 'python', Script: 'print("hello world")' };
    const { normalized } = normalizeArgumentKeys(raw, schema);
    expect(normalized.language).toBe('python');
    expect(normalized.code).toBe('print("hello world")');
  });

  it('normalizes packages argument synonyms and single string to array', () => {
    const schema = SAMPLE_TOOLS.find((t) => t.name === 'install_package')!.parameters as JsonSchema;
    const raw = { package: 'numpy' };
    const { normalized } = normalizeArgumentKeys(raw, schema);
    expect(normalized.packages).toBe('numpy');

    const coerced = coerceScalar(normalized.packages, (schema.properties ?? {}).packages as JsonSchema);
    expect(coerced.value).toEqual(['numpy']);
  });

  it('does not comma-split strings into arrays (validate-first spec)', () => {
    const schema = SAMPLE_TOOLS.find((t) => t.name === 'install_package')!.parameters as JsonSchema;
    const coerced = coerceScalar('requests, beautifulsoup4, lxml', (schema.properties ?? {}).packages as JsonSchema);
    // A comma inside a string may be legitimate data; the repair engine wraps
    // it as one item rather than inventing three.
    expect(coerced.value).toEqual(['requests, beautifulsoup4, lxml']);
  });

  it('normalizes language enum casing and aliases', () => {
    const schema = SAMPLE_TOOLS.find((t) => t.name === 'run_code')!.parameters as JsonSchema;

    const c1 = coerceScalar('PYTHON', (schema.properties ?? {}).language as JsonSchema);
    expect(c1.value).toBe('python');

    const c2 = coerceScalar('py', (schema.properties ?? {}).language as JsonSchema);
    expect(c2.value).toBe('python');

    const c3 = coerceScalar('js', (schema.properties ?? {}).language as JsonSchema);
    expect(c3.value).toBe('javascript');

    const c4 = coerceScalar('ts', (schema.properties ?? {}).language as JsonSchema);
    expect(c4.value).toBe('typescript');
  });

  it('coerces numeric and boolean strings', () => {
    const numSchema = { type: 'integer' };
    expect(coerceScalar('42', numSchema).value).toBe(42);
    // Catalogue v2: an integer field never truncates a fractional value. The
    // plan requires rejecting 1.5 rather than silently flooring it.
    expect(coerceScalar('42.7', numSchema).value).toBe('42.7');

    const boolSchema = { type: 'boolean' };
    expect(coerceScalar('true', boolSchema).value).toBe(true);
    expect(coerceScalar('yes', boolSchema).value).toBe(true);
    expect(coerceScalar('0', boolSchema).value).toBe(false);
  });
});

describe('Full Tool Call Normalization & Strict Secondary Validation', () => {
  it('successfully repairs and executes valid calls with minor malformations', () => {
    const runCodeDef = SAMPLE_TOOLS.find((t) => t.name === 'run_code')!;
    const outcome = validateToolArguments(runCodeDef, "{ 'Lang': 'py', 'code': 'print(1)', }");

    expect(outcome.ok).toBe(true);
    expect(outcome.value).toEqual({
      language: 'python',
      code: 'print(1)',
    });
    expect(outcome.repairs?.length).toBeGreaterThan(0);
  });

  it('moves a required argument the model named with a common alias', () => {
    const searchDef = {
      name: 'web_search',
      description: 'Search the web',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for' },
        },
        required: ['query'],
      },
    } as unknown as Parameters<typeof validateToolArguments>[0];

    // The model supplied the content under another name for the same slot.
    for (const alias of ['q', 'search_query', 'objective', 'search_terms']) {
      const aliased = validateToolArguments(searchDef, { [alias]: 'linear.app hero layout' });
      expect(aliased.ok, alias).toBe(true);
      expect(aliased.value, alias).toEqual({ query: 'linear.app hero layout' });
    }

    // Catalogue v2: two different values for one slot are an ambiguous intent
    // and are refused, not resolved by preferring the canonical key.
    const explicit = validateToolArguments(searchDef, { query: 'kept', q: 'ignored' });
    expect(explicit.ok).toBe(false);
    expect(explicit.errors.join(' ')).toMatch(/Conflicting values/i);

    // An empty alias is not a value, so the call still fails rather than
    // searching for nothing.
    const empty = validateToolArguments(searchDef, { q: '   ' });
    expect(empty.ok).toBe(false);
  });

  it('fails safely when required code is missing, without fabricating user intent', () => {
    const runCodeDef = SAMPLE_TOOLS.find((t) => t.name === 'run_code')!;
    const outcome = validateToolArguments(runCodeDef, { language: 'python' });

    expect(outcome.ok).toBe(false);
    expect(outcome.errors.some((e) => e.includes('missing required argument "code"'))).toBe(true);
    expect(outcome.value.code).toBeUndefined(); // NEVER fabricate code
  });

  it('runs normalizeAndValidateToolCall through end-to-end pipeline', () => {
    const candidate = {
      toolName: 'runCode',
      arguments: '```json\n{ "script": "import math\\nprint(math.sqrt(16))", "language": "PYTHON" }\n```',
    };

    const res = normalizeAndValidateToolCall(candidate, SAMPLE_TOOLS);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('repaired');
    expect(res.canonicalCall.toolName).toBe('run_code');
    expect(res.canonicalCall.arguments).toEqual({
      language: 'python',
      code: 'import math\nprint(math.sqrt(16))',
    });
    expect(res.repairsApplied.length).toBeGreaterThan(0);
  });

  it('returns clean validation failure for unknown tool calls', () => {
    const candidate = {
      toolName: 'teleport_user',
      arguments: { destination: 'mars' },
    };

    const res = normalizeAndValidateToolCall(candidate, SAMPLE_TOOLS);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('rejected_unknown_tool');
    expect(res.errors[0]).toContain('Unknown tool "teleport_user"');
  });

  it('preserves valid JSON string content for write_file and refuses literal object content', () => {
    const writeDef = SAMPLE_TOOLS.find((t) => t.name === 'write_file')!;
    const jsonString = '{"name":"rate-limiter","private":true}';
    const stringOutcome = validateToolArguments(writeDef, { path: 'package.json', content: jsonString });
    expect(stringOutcome.ok).toBe(true);
    expect(stringOutcome.value.content).toBe(jsonString);
    expect(stringOutcome.repairs).toEqual([]);

    const objOutcome = validateToolArguments(writeDef, {
      path: 'package.json',
      content: { name: 'rate-limiter', scripts: { test: 'vitest' } },
    });
    // Catalogue v2: an object is never serialized into `content`. Rendering it
    // as text would write a representation the model never authored, so the
    // call is rejected with the expected type instead.
    expect(objOutcome.ok).toBe(false);
    expect(objOutcome.errors.some((e) => e.includes('"content"'))).toBe(true);

    const badPathOutcome = validateToolArguments(writeDef, {
      path: { dir: 'rate-limiter' },
      content: 'ok',
    });
    expect(badPathOutcome.ok).toBe(false);
    expect(badPathOutcome.errors.some((e) => e.includes('"path" must be a string'))).toBe(true);
  });
});

describe('Shared Tool Runner Resilience', () => {
  const context = (overrides: Partial<SwarmToolContext> = {}): SwarmToolContext => ({
    runId: 'run-test' as SwarmToolContext['runId'],
    taskId: 'task-test' as SwarmToolContext['taskId'],
    agentId: 'agent-test' as SwarmToolContext['agentId'],
    conversationId: 'conversation-test',
    capabilities: ['code', 'files', 'web_search'],
    signal: new AbortController().signal,
    ...overrides,
  });
  const call = (tool: string, args: Record<string, unknown>): SwarmToolCall => ({
    id: `call-${tool}`,
    tool,
    args,
    raw: JSON.stringify({ tool, args }),
  });

  it('returns structured validation errors for missing arguments', async () => {
    const result = await runSwarmTool(call('run_shell', {}), context());
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('validation');
    expect(result.data).toMatchObject({ category: 'validation', attempts: 1 });
  });

  it('retries an explicitly retryable web search failure once', async () => {
    let attempts = 0;
    const result = await runSwarmTool(call('web_search', { query: 'vitest' }), context(), {
      webSearch: async () => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('temporary upstream failure'), { retryable: true });
        return { ok: true, summary: 'result' };
      },
    });
    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(result.data).toMatchObject({ attempts: 2 });
  });

  it('does not retry side-effecting sandbox tools', async () => {
    let attempts = 0;
    const result = await runSwarmTool(call('run_shell', { command: 'pwd' }), context(), {
      execute: async () => {
        attempts += 1;
        throw new Error('failed');
      },
    });
    expect(result.ok).toBe(false);
    expect(attempts).toBe(1);
  });

  it('returns cancellation instead of throwing', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runSwarmTool(call('run_shell', { command: 'pwd' }), context({ signal: controller.signal }));
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('Aborted');
  });
});

describe('Fallback Protocol Resilience (fallback.ts)', () => {
  it('parses fallback tool calls with trailing commas or unquoted keys', () => {
    const text = 'I will run the command:\n<<CALL_TOOL name="run_shell">>\n{ command: "git branch", }\n<<END_CALL>>';
    const parsed = parseFallbackToolCall(text);
    expect(parsed).not.toBeNull();
    expect(parsed?.toolName).toBe('run_shell');
    expect(parsed?.arguments).toEqual({ command: 'git branch' });
  });

  it('parses fallback tool calls containing markdown fences', () => {
    const text = '<<CALL_TOOL name="web_search">>\n```json\n{\n  "query": "vitest coverage"\n}\n```\n<<END_CALL>>';
    const parsed = parseFallbackToolCall(text);
    expect(parsed).not.toBeNull();
    expect(parsed?.toolName).toBe('web_search');
    expect(parsed?.arguments).toEqual({ query: 'vitest coverage' });
  });
});
