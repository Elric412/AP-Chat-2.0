import { z } from 'zod';
import { WireValueSchema } from './wire';
import { BUILT_IN_SERVERS, normalizeExtensionName, type ServerDefinition } from './registry';

export const CustomServerSchema = z.object({
  command: z.array(z.string().min(1)).min(1),
  extensions: z.array(z.string().min(1)).optional(),
  disabled: z.boolean().optional(),
  env: z.record(z.string(), z.string()).optional(),
  initialization: z.record(z.string(), WireValueSchema).optional(),
});
export type CustomServer = z.infer<typeof CustomServerSchema>;

export const LspConfigObjectSchema = z.record(z.string(), z.union([z.literal(true), CustomServerSchema]));
export type LspConfigObject = z.infer<typeof LspConfigObjectSchema>;

export const LspConfigSchema = z.union([z.boolean(), LspConfigObjectSchema]);
export type LspConfig = z.infer<typeof LspConfigSchema>;

export interface ResolvedLspConfig {
  enabled: boolean;
  disabledIds: ReadonlySet<string>;
  custom: Map<string, ServerDefinition>;
  downloadsEnabled: boolean;
  maxProcessesPerUser: number;
  maxProcessesGlobal: number;
  startupTimeoutMs: number;
  requestTimeoutMs: number;
  diagnosticsTimeoutMs: number;
  idleTtlMs: number;
  gracefulShutdownMs: number;
  maxOpenDocuments: number;
  maxOutstandingRequests: number;
  maxFrameBytes: number;
  maxDiagnostics: number;
  maxResults: number;
  cacheTtlMs: number;
  cacheMaxEntries: number;
}

export const DEFAULT_LSP_CONFIG: ResolvedLspConfig = {
  enabled: true,
  disabledIds: new Set(),
  custom: new Map(),
  downloadsEnabled: false,
  maxProcessesPerUser: 6,
  maxProcessesGlobal: 24,
  startupTimeoutMs: 30_000,
  requestTimeoutMs: 15_000,
  diagnosticsTimeoutMs: 8_000,
  idleTtlMs: 10 * 60_000,
  gracefulShutdownMs: 3_000,
  maxOpenDocuments: 200,
  maxOutstandingRequests: 32,
  maxFrameBytes: 16 * 1024 * 1024,
  maxDiagnostics: 500,
  maxResults: 200,
  cacheTtlMs: 30_000,
  cacheMaxEntries: 512,
};

const SECRET_ENV_PATTERN = /(key|secret|token|password|credential|auth)/i;

export function parseLspConfig(input: LspConfig | null | undefined): ResolvedLspConfig {
  if (input === undefined || input === null) return { ...DEFAULT_LSP_CONFIG, enabled: false };
  if (input === false) return { ...DEFAULT_LSP_CONFIG, enabled: false };
  if (input === true) return { ...DEFAULT_LSP_CONFIG, enabled: true };
  const disabledIds = new Set<string>();
  const custom = new Map<string, ServerDefinition>();
  for (const [name, entry] of Object.entries(input)) {
    if (entry === true) continue;
    if (entry.disabled === true) {
      disabledIds.add(name);
      continue;
    }
    const extensions = (entry.extensions ?? []).map(normalizeExtensionName);
    custom.set(name, {
      id: name,
      displayName: name,
      extensions,
      languageIds: [],
      command: entry.command,
      rootMarkers: [],
      priority: 30,
      coRun: true,
      envDefaults: entry.env,
      initializationOptions: entry.initialization,
    });
  }
  return { ...DEFAULT_LSP_CONFIG, enabled: true, disabledIds, custom };
}

export function isSecretEnvName(name: string): boolean {
  return SECRET_ENV_PATTERN.test(name) || name === 'SUPABASE_SERVICE_ROLE_KEY' || name === 'DATABASE_URL';
}

export function mergeDefinitions(config: ResolvedLspConfig): ServerDefinition[] {
  const byId = new Map<string, ServerDefinition>();
  for (const definition of BUILT_IN_SERVERS) {
    if (config.disabledIds.has(definition.id)) continue;
    byId.set(definition.id, definition);
  }
  for (const [id, definition] of config.custom.entries()) {
    if (config.disabledIds.has(id)) continue;
    byId.set(id, definition);
  }
  return [...byId.values()];
}

function envInt(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

export function parseLspConfigFromEnv(env: Readonly<Record<string, string | undefined>>): ResolvedLspConfig {
  let base: ResolvedLspConfig;
  const raw = env.APCHAT_LSP;
  if (raw === undefined) {
    base = { ...DEFAULT_LSP_CONFIG };
  } else if (raw === '0' || raw === 'false') {
    base = { ...DEFAULT_LSP_CONFIG, enabled: false };
  } else if (raw === '1' || raw === 'true') {
    base = { ...DEFAULT_LSP_CONFIG, enabled: true };
  } else {
    try {
      base = parseLspConfig(LspConfigSchema.parse(JSON.parse(raw)));
    } catch {
      base = { ...DEFAULT_LSP_CONFIG };
    }
  }
  const kill = env.LSP_ENABLED;
  const enabled = kill === '0' || kill === 'false' ? false : kill === '1' || kill === 'true' ? true : base.enabled;
  return {
    ...base,
    enabled,
    downloadsEnabled: env.LSP_DOWNLOAD === '1' || env.LSP_DOWNLOADS === '1' || base.downloadsEnabled,
    maxProcessesPerUser: envInt(env, 'LSP_MAX_PROCESSES_PER_USER', base.maxProcessesPerUser),
    maxProcessesGlobal: envInt(env, 'LSP_MAX_PROCESSES_GLOBAL', base.maxProcessesGlobal),
    startupTimeoutMs: envInt(env, 'LSP_STARTUP_TIMEOUT_MS', base.startupTimeoutMs),
    requestTimeoutMs: envInt(env, 'LSP_REQUEST_TIMEOUT_MS', base.requestTimeoutMs),
    diagnosticsTimeoutMs: envInt(env, 'LSP_DIAGNOSTICS_TIMEOUT_MS', base.diagnosticsTimeoutMs),
    idleTtlMs: envInt(env, 'LSP_IDLE_TTL_MS', base.idleTtlMs),
    gracefulShutdownMs: envInt(env, 'LSP_GRACEFUL_SHUTDOWN_MS', base.gracefulShutdownMs),
    cacheTtlMs: envInt(env, 'LSP_CACHE_TTL_MS', base.cacheTtlMs),
    maxOpenDocuments: envInt(env, 'LSP_MAX_OPEN_DOCUMENTS', base.maxOpenDocuments),
    maxOutstandingRequests: envInt(env, 'LSP_MAX_OUTSTANDING_REQUESTS', base.maxOutstandingRequests),
  };
}

export function configFingerprint(config: ResolvedLspConfig, definition: ServerDefinition): string {
  const parts = [
    definition.id,
    definition.command.join(' '),
    definition.extensions.join(','),
    definition.priority.toString(),
    config.enabled ? '1' : '0',
    [...config.disabledIds].sort().join(','),
  ];
  let hash = 5381;
  const text = parts.join('|');
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return hash.toString(16).padStart(8, '0');
}
