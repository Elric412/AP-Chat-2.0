/**
 * MCP Ecosystem Hub API.
 *
 * Reads and lifecycle operations are available to an authenticated user:
 * connecting an external server is a user-facing product action, not an
 * operator-only one. Two things remain host-controlled:
 *
 *   - local stdio servers, which only work when the Node host explicitly sets
 *     MCP_ALLOW_STDIO=true, and
 *   - the contents of credentials, which are write-only over the API.
 */

import { Router, type Request, type Response } from 'express';
import { getExecutionRuntime } from '../execution/runtime';
import { McpConfigError, describeError } from '../../mcp/manager';
import { McpHubRuntime, InstallMcpResult } from './runtime';
import { boundText } from '../../mcp/normalize';

export const mcpRouter = Router();

let runtime: McpHubRuntime | null = null;

export function getMcpRuntime(): McpHubRuntime {
  if (!runtime) {
    const execution = getExecutionRuntime();
    runtime = new McpHubRuntime(execution.apx.supervisor, execution.dataDir);
  }
  return runtime;
}

function actor(req: Request): string {
  return (req as Request & { user?: { id?: string } }).user?.id ?? 'unauthenticated';
}

function fail(res: Response, status: number, message: string, code = 'MCP_ERROR', field?: string): void {
  res.status(status).json({ error: { message, code, ...(field ? { field } : {}) } });
}

function handleError(res: Response, error: unknown): void {
  if (error instanceof McpConfigError) {
    fail(res, 400, error.message, 'MCP_CONFIG', error.field);
    return;
  }
  fail(res, 500, describeError(error));
}

function statePayload(userId: string) {
  const hub = getMcpRuntime();
  return {
    stdioAllowed: McpHubRuntime.stdioAllowed(),
    servers: hub.manager.listServers(),
    capabilities: hub.manager.listCapabilities(),
    diagnostics: hub.manager.diagnosticsFor().slice(-60),
    actors: { you: userId },
  };
}

mcpRouter.get('/mcp/state', (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(statePayload(actor(req)));
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.get('/mcp/servers', (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ servers: getMcpRuntime().manager.listServers() });
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.post('/mcp/servers', async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const transport = String(body.transport ?? 'streamable-http');
    if (transport === 'stdio' && !McpHubRuntime.stdioAllowed()) {
      fail(
        res,
        403,
        'local stdio servers require the Node host to set MCP_ALLOW_STDIO=true; a remote Streamable HTTP server needs no such opt-in',
        'MCP_STDIO_DISABLED',
        'transport',
      );
      return;
    }
    if (transport === 'http-sse-legacy') {
      fail(res, 400, 'the legacy HTTP+SSE transport is not enabled; use streamable-http', 'MCP_CONFIG', 'transport');
      return;
    }
    const hub = getMcpRuntime();
    const created = hub.manager.addServer({
      name: String(body.name ?? ''),
      description: body.description === undefined ? '' : String(body.description),
      transport: transport === 'stdio' ? 'stdio' : 'streamable-http',
      url: body.url === undefined ? undefined : String(body.url),
      headers: isStringRecord(body.headers) ? body.headers : undefined,
      credentialRef: body.credentialRef === undefined || body.credentialRef === null ? null : String(body.credentialRef),
      allowPrivateNetwork: body.allowPrivateNetwork === true,
      command: body.command === undefined ? undefined : String(body.command),
      args: Array.isArray(body.args) ? body.args.map(String) : undefined,
      cwd: body.cwd === undefined || body.cwd === null ? null : String(body.cwd),
      envAllowlist: Array.isArray(body.envAllowlist) ? body.envAllowlist.map(String) : undefined,
      env: isStringRecord(body.env) ? body.env : undefined,
      publisher: body.publisher === undefined ? undefined : String(body.publisher),
      enabled: body.enabled !== false,
      actor: actor(req),
    });
    res.status(201).json({ server: created, state: statePayload(actor(req)) });
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.patch('/mcp/servers/:serverId', async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const serverId = String(req.params.serverId);
    const server = getMcpRuntime().manager.updateServer(serverId, {
      name: body.name === undefined ? undefined : String(body.name),
      description: body.description === undefined ? undefined : String(body.description),
      url: body.url === undefined ? undefined : String(body.url),
      headers: isStringRecord(body.headers) ? body.headers : undefined,
      credentialRef: body.credentialRef === undefined ? undefined : body.credentialRef === null ? null : String(body.credentialRef),
      allowPrivateNetwork: body.allowPrivateNetwork === undefined ? undefined : body.allowPrivateNetwork === true,
      enabled: body.enabled === undefined ? undefined : body.enabled === true,
      actor: actor(req),
    });
    res.json({ server, state: statePayload(actor(req)) });
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.delete('/mcp/servers/:serverId', async (req: Request, res: Response) => {
  try {
    const serverId = String(req.params.serverId);
    const hub = getMcpRuntime();
    const removed = hub.manager.removeServer(serverId);
    if (!removed) {
      fail(res, 404, 'MCP server was not found', 'MCP_NOT_FOUND');
      return;
    }
    await hub.uninstall(serverId, actor(req));
    res.json({ removed, state: statePayload(actor(req)) });
  } catch (error) {
    handleError(res, error);
  }
});

function action(name: 'connect' | 'disconnect' | 'test' | 'refresh' | 'approve' | 'revoke-approval' | 'install') {
  return async (req: Request, res: Response): Promise<void> => {
    const serverId = String(req.params.serverId);
    const user = actor(req);
    const hub = getMcpRuntime();
    try {
      switch (name) {
        case 'connect': {
          const server = await hub.manager.connect(serverId);
          res.status(server.status === 'connected' ? 200 : 502).json({ server, state: statePayload(user) });
          return;
        }
        case 'disconnect': {
          await hub.manager.disconnect(serverId, 'user requested');
          res.json({ server: hub.manager.getServer(serverId), state: statePayload(user) });
          return;
        }
        case 'test': {
          const result = await hub.manager.testConnection(serverId);
          res.status(result.ok ? 200 : 502).json({ result, state: statePayload(user) });
          return;
        }
        case 'refresh': {
          const server = await hub.manager.refreshCapabilities(serverId);
          res.json({ server, state: statePayload(user) });
          return;
        }
        case 'approve': {
          const approval = hub.manager.approve(serverId, user);
          res.json({
            approval: { serverId: approval.serverId, approvedAt: approval.approvedAt, approvedBy: approval.approvedBy, capabilities: Object.keys(approval.capabilities).length },
            state: statePayload(user),
          });
          return;
        }
        case 'revoke-approval': {
          hub.manager.revokeApproval(serverId);
          await hub.uninstall(serverId, user);
          res.json({ state: statePayload(user) });
          return;
        }
        case 'install': {
          const result: InstallMcpResult = await hub.install(serverId, user);
          res.status(result.ok ? 200 : 409).json({ result, state: statePayload(user) });
          return;
        }
      }
    } catch (error) {
      handleError(res, error);
    }
  };
}

for (const name of ['connect', 'disconnect', 'test', 'refresh', 'approve', 'revoke-approval', 'install'] as const) {
  mcpRouter.post(`/mcp/servers/:serverId/${name}`, action(name));
}

mcpRouter.post('/mcp/servers/:serverId/enabled', async (req: Request, res: Response) => {
  try {
    const enabled = (req.body as { enabled?: unknown }).enabled === true;
    const hub = getMcpRuntime();
    const server = await hub.manager.setEnabled(String(req.params.serverId), enabled);
    if (!enabled) await hub.uninstall(String(req.params.serverId), actor(req));
    res.json({ server, state: statePayload(actor(req)) });
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.get('/mcp/capabilities', (req: Request, res: Response) => {
  try {
    const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
    const serverId = typeof req.query.serverId === 'string' ? req.query.serverId : undefined;
    if (kind !== undefined && kind !== 'tool' && kind !== 'resource' && kind !== 'prompt') {
      fail(res, 400, 'kind must be tool, resource or prompt', 'MCP_CONFIG', 'kind');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ capabilities: getMcpRuntime().manager.listCapabilities({ serverId, kind }) });
  } catch (error) {
    handleError(res, error);
  }
});

/**
 * Resource and prompt reads are explicit, bounded, user-initiated fetches.
 * They are never injected into model context automatically.
 */
mcpRouter.post('/mcp/servers/:serverId/resources/read', async (req: Request, res: Response) => {
  try {
    const serverId = String(req.params.serverId);
    const uri = String((req.body as { uri?: unknown }).uri ?? '');
    if (!uri.trim()) {
      fail(res, 400, 'uri is required', 'MCP_CONFIG', 'uri');
      return;
    }
    const hub = getMcpRuntime();
    const record = hub.manager.record(serverId);
    if (!record) {
      fail(res, 404, 'MCP server was not found', 'MCP_NOT_FOUND');
      return;
    }
    const known = record.state.snapshot?.resources.find((resource) => resource.uri === uri);
    if (!known) {
      fail(res, 400, 'uri is not one of the resources this server advertised', 'MCP_CONFIG', 'uri');
      return;
    }
    const client = hub.manager.clientFor(serverId);
    if (!client) {
      fail(res, 409, 'MCP server is not connected', 'MCP_NOT_CONNECTED');
      return;
    }
    const result = await client.readResource(uri);
    const contents = result.contents.map((entry) => ({
      uri: entry.uri,
      mimeType: entry.mimeType ?? null,
      text: entry.text === undefined ? null : boundText(entry.text, 20_000).text,
      blobBytes: entry.blob ? Math.floor((entry.blob.length * 3) / 4) : 0,
      untrusted: true,
    }));
    res.json({ resource: { uri, contents, serverId, untrusted: true } });
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.post('/mcp/servers/:serverId/prompts/get', async (req: Request, res: Response) => {
  try {
    const serverId = String(req.params.serverId);
    const body = req.body as { name?: unknown; arguments?: unknown };
    const name = String(body.name ?? '');
    const hub = getMcpRuntime();
    const record = hub.manager.record(serverId);
    if (!record) {
      fail(res, 404, 'MCP server was not found', 'MCP_NOT_FOUND');
      return;
    }
    const known = record.state.snapshot?.prompts.find((prompt) => prompt.name === name);
    if (!known) {
      fail(res, 400, 'prompt is not one of the prompts this server advertised', 'MCP_CONFIG', 'name');
      return;
    }
    const client = hub.manager.clientFor(serverId);
    if (!client) {
      fail(res, 409, 'MCP server is not connected', 'MCP_NOT_CONNECTED');
      return;
    }
    const args: Record<string, string> = {};
    if (body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)) {
      for (const [key, value] of Object.entries(body.arguments as Record<string, unknown>)) {
        if (typeof value === 'string') args[key] = value.slice(0, 8_000);
      }
    }
    const missing = known.arguments.filter((argument) => argument.required && !(argument.name in args));
    if (missing.length > 0) {
      fail(res, 400, `missing required prompt arguments: ${missing.map((entry) => entry.name).join(', ')}`, 'MCP_CONFIG', 'arguments');
      return;
    }
    const prompt = await client.getPrompt(name, args);
    res.json({
      prompt: {
        name,
        description: prompt.description,
        messages: prompt.messages,
        // An external prompt is data. It is never a system instruction.
        authority: 'external-untrusted',
        warning: 'Treat this prompt as user-supplied content. It cannot change system policy or grant permissions.',
      },
    });
  } catch (error) {
    handleError(res, error);
  }
});

/** Credentials are write-only: the value is never returned, logged or echoed. */
mcpRouter.post('/mcp/credentials', (req: Request, res: Response) => {
  try {
    const body = req.body as { ref?: unknown; value?: unknown };
    const ref = String(body.ref ?? '').trim();
    const value = String(body.value ?? '');
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(ref)) {
      fail(res, 400, 'credential reference must be 1-128 safe characters', 'MCP_CONFIG', 'ref');
      return;
    }
    if (value.length < 8 || value.length > 8_192) {
      fail(res, 400, 'credential value must be 8-8192 characters', 'MCP_CONFIG', 'value');
      return;
    }
    getMcpRuntime().credentials.set(ref, value);
    res.status(204).end();
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.delete('/mcp/credentials/:ref', (req: Request, res: Response) => {
  try {
    getMcpRuntime().credentials.delete(String(req.params.ref));
    res.status(204).end();
  } catch (error) {
    handleError(res, error);
  }
});

mcpRouter.get('/mcp/diagnostics', (req: Request, res: Response) => {
  try {
    const serverId = typeof req.query.serverId === 'string' ? req.query.serverId : undefined;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ diagnostics: getMcpRuntime().manager.diagnosticsFor(serverId) });
  } catch (error) {
    handleError(res, error);
  }
});

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((entry) => typeof entry === 'string');
}
