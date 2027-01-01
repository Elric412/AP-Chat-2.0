import path from 'node:path';

/** Detect serverless environments where the bundle root is read-only and `/tmp` is writable. */
export function isServerlessReadOnlyHost(): boolean {
  return Boolean(
    process.env.VERCEL ||
      process.env.VERCEL_ENV ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.NOW_REGION,
  );
}

export function resolveDataDir(): string {
  const configured = process.env.DATA_DIR?.trim();
  if (configured) return configured;
  return isServerlessReadOnlyHost()
    ? '/tmp/byok-data'
    : path.join(process.cwd(), 'data');
}

export function resolveExecutionDataDir(): string {
  const configured = process.env.EXECUTION_DATA_DIR?.trim();
  if (configured) return configured;
  return isServerlessReadOnlyHost()
    ? '/tmp/byok-execution'
    : path.join(resolveDataDir(), 'execution');
}

export function resolveApxDataDir(): string {
  const configured = process.env.APX_DATA_DIR?.trim();
  if (configured) return configured;
  return resolveDataDir();
}

export function resolveSandboxDir(): string {
  const configured = process.env.SANDBOX_DATA_DIR?.trim();
  if (configured) return configured;
  return path.join(resolveDataDir(), 'sandboxes');
}

export function resolveWritableSkillsDir(): string {
  const configured = (process.env.SKILLS_DIR ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .find(Boolean);
  if (configured) return configured;
  return isServerlessReadOnlyHost()
    ? '/tmp/byok-skills'
    : path.resolve(process.cwd(), '.agents/skills');
}

export function resolveSuperAgentWorkspaceDir(): string {
  const configured = process.env.SUPERAGENT_WORKSPACE?.trim();
  if (configured) return configured;
  return path.join(resolveDataDir(), 'superagent-workspace');
}
