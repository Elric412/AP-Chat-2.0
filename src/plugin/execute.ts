/**
 * Execution for declarative plugin tools.
 *
 * Composite tools chain tools the run already has; HTTP tools make exactly one
 * request from the browser. Neither can reach the registry directly, so a
 * plugin tool is governed by the same gates and validation as any other call.
 */

import type { ToolCall, ToolResult } from '../types/messages';
import type {
  PluginCredentialReference,
  PluginToolContribution,
  PluginWorkflowContribution,
} from './types';

export interface PluginToolRuntime {
  dispatch: (call: ToolCall, signal?: AbortSignal) => Promise<ToolResult>;
  signal?: AbortSignal;
  /** Host-mediated credential lookup. The resolved value never leaves this call. */
  resolveCredential?: (reference: PluginCredentialReference) => Promise<string | null> | string | null;
}

const MAX_HTTP_CHARS = 20_000;
const HTTP_TIMEOUT_MS = 20_000;
const MAX_DEPTH = 2;

const TEMPLATE_RE = /\{\{\s*(input|steps)\.([\w.-]+)\s*\}\}/g;
const EXACT_TEMPLATE_RE = /^\{\{\s*(input|steps)\.([\w.-]+)\s*\}\}$/;

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function lookup(path: string, input: Record<string, unknown>, outputs: string[]): unknown {
  const segments = path.split('.');
  const head = segments[0];
  if (head === 'input') {
    let current: unknown = input;
    for (const key of segments.slice(1)) {
      if (current === null || typeof current !== 'object') return undefined;
      current = (current as Record<string, unknown>)[key];
    }
    return current;
  }
  if (head === 'steps') {
    const index = Number(segments[1]);
    return Number.isInteger(index) ? outputs[index] : undefined;
  }
  return undefined;
}

function resolveTemplate(value: unknown, input: Record<string, unknown>, outputs: string[]): unknown {
  if (typeof value === 'string') {
    const exact = value.match(EXACT_TEMPLATE_RE);
    if (exact) return lookup(`${exact[1]}.${exact[2]}`, input, outputs);
    return value.replace(TEMPLATE_RE, (match, source: string, path: string) => {
      const resolved = lookup(`${source}.${path}`, input, outputs);
      return resolved === undefined ? match : stringify(resolved);
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolveTemplate(item, input, outputs));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, resolveTemplate(item, input, outputs)]),
    );
  }
  return value;
}

export async function runPluginTool(
  tool: PluginToolContribution,
  call: ToolCall,
  runtime: PluginToolRuntime,
  depth = 0,
): Promise<ToolResult> {
  try {
    if (tool.kind === 'composite') {
      return await runComposite(tool, call, runtime, depth);
    }
    return await runHttp(tool, call, runtime);
  } catch (error) {
    return {
      toolCallId: call.id,
      output: `Plugin tool "${tool.name}" failed: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }
}

async function runComposite(
  tool: PluginToolContribution,
  call: ToolCall,
  runtime: PluginToolRuntime,
  depth: number,
): Promise<ToolResult> {
  if (depth >= MAX_DEPTH) {
    return {
      toolCallId: call.id,
      output: `Plugin tool "${tool.name}" exceeded the maximum composite depth of ${MAX_DEPTH}.`,
      isError: true,
    };
  }
  if (!tool.steps || tool.steps.length === 0 || !tool.output) {
    return { toolCallId: call.id, output: `Plugin tool "${tool.name}" has no steps.`, isError: true };
  }

  const input = (call.arguments ?? {}) as Record<string, unknown>;
  const outputs: string[] = [];
  for (const [index, step] of tool.steps.entries()) {
    const resolved = resolveTemplate(step.arguments, input, outputs);
    const args = Object.fromEntries(
      Object.entries((resolved && typeof resolved === 'object' ? resolved : {}) as Record<string, unknown>).filter(
        ([, value]) => value !== undefined,
      ),
    );
    const result = await runtime.dispatch(
      {
        id: `${call.id}:${index + 1}`,
        toolName: step.tool,
        arguments: args,
        status: 'executing',
      },
      runtime.signal,
    );
    const text = typeof result.output === 'string' ? result.output : stringify(result.output);
    if (result.isError) {
      return {
        toolCallId: call.id,
        output: `Plugin tool "${tool.name}" failed at step ${index + 1} (${step.tool}):\n${text}`,
        isError: true,
      };
    }
    outputs.push(text);
  }

  const output = String(resolveTemplate(tool.output, input, outputs));
  return { toolCallId: call.id, output, isError: false };
}

export async function runPluginWorkflow(
  workflow: PluginWorkflowContribution,
  call: ToolCall,
  runtime: PluginToolRuntime,
): Promise<ToolResult> {
  const composite: PluginToolContribution = {
    kind: 'composite',
    name: `workflow_${workflow.id}`,
    description: workflow.description ?? workflow.title,
    inputSchema: workflow.inputSchema ?? { type: 'object', properties: {} },
    steps: workflow.steps.map((step) => ({ tool: step.tool, arguments: step.arguments })),
    output: workflow.output ?? `{{steps.${workflow.steps.length - 1}.output}}`,
  };
  return runPluginTool(composite, call, runtime);
}

async function runHttp(
  tool: PluginToolContribution,
  call: ToolCall,
  runtime: PluginToolRuntime,
): Promise<ToolResult> {
  const request = tool.request;
  if (!request) return { toolCallId: call.id, output: `Plugin tool "${tool.name}" has no request block.`, isError: true };

  const input = (call.arguments ?? {}) as Record<string, unknown>;
  const url = String(resolveTemplate(request.url, input, []));
  if (!/^https:\/\//i.test(url)) {
    return { toolCallId: call.id, output: `Plugin tool "${tool.name}" refused a non-HTTPS URL.`, isError: true };
  }

  const headers: Record<string, string> = {
    accept: 'application/json, text/plain;q=0.9',
    ...(request.headers ?? {}),
  };
  for (const name of Object.keys(headers)) {
    if (/^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token)$/i.test(name.trim())) {
      return {
        toolCallId: call.id,
        output: `Plugin tool "${tool.name}" refused a literal secret header; use a credential reference.`,
        isError: true,
      };
    }
  }
  if (request.credentialRef) {
    if (!runtime.resolveCredential) {
      return {
        toolCallId: call.id,
        output: `Plugin tool "${tool.name}" needs credential reference "${request.credentialRef.ref}", but no credential resolver is available.`,
        isError: true,
      };
    }
    let resolved: string | null;
    try {
      resolved = await runtime.resolveCredential(request.credentialRef);
    } catch {
      return { toolCallId: call.id, output: `Plugin tool "${tool.name}" could not resolve its credential reference.`, isError: true };
    }
    if (!resolved) {
      return {
        toolCallId: call.id,
        output: `Plugin tool "${tool.name}" credential reference "${request.credentialRef.ref}" is not available.`,
        isError: true,
      };
    }
    if (request.credentialRef.placement === 'bearer') {
      headers.authorization = `Bearer ${resolved}`;
    } else {
      headers[request.credentialRef.header ?? ''] = resolved;
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), tool.timeoutMs ?? HTTP_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  runtime.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const method = request.method ?? 'GET';
    const body = method === 'GET' ? undefined : JSON.stringify(resolveTemplate(request.body ?? {}, input, []));
    if (body) headers['content-type'] = 'application/json';

    const response = await fetch(url, {
      method,
      headers,
      ...(body ? { body } : {}),
      signal: controller.signal,
    });
    const text = await response.text();
    const clipped = text.length > MAX_HTTP_CHARS ? `${text.slice(0, MAX_HTTP_CHARS)}\n… truncated` : text;
    let rendered = clipped;
    try {
      rendered = JSON.stringify(JSON.parse(clipped), null, 2);
    } catch {
      // Plain text is the payload; render it as-is.
    }
    return {
      toolCallId: call.id,
      output: `HTTP ${response.status} ${response.statusText} — ${url}\n\n${rendered}`,
      isError: !response.ok,
    };
  } finally {
    clearTimeout(timeout);
    runtime.signal?.removeEventListener('abort', onAbort);
  }
}
