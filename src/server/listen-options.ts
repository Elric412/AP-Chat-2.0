export interface ListenOptions {
  port: number;
  host: string;
}

function parseValidPort(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
}

// Container environments export PORT=8080 for an outer proxy; honoring CLI flags
// first lets `npm run dev -- --port 3000` bind port 3000 without env overrides.
export function resolveListenOptions(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): ListenOptions {
  let cliPort: number | null = null;
  let cliHost: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') {
      const next = parseValidPort(argv[i + 1]);
      if (next !== null) {
        cliPort = next;
        i++;
      }
      continue;
    }
    if (arg.startsWith('--port=')) {
      const next = parseValidPort(arg.slice('--port='.length));
      if (next !== null) cliPort = next;
      continue;
    }
    if (arg.startsWith('-p=')) {
      const next = parseValidPort(arg.slice('-p='.length));
      if (next !== null) cliPort = next;
      continue;
    }
    if (arg === '--host' && argv[i + 1]?.trim()) {
      cliHost = argv[i + 1].trim();
      i++;
      continue;
    }
    if (arg.startsWith('--host=')) {
      const hostVal = arg.slice('--host='.length).trim();
      if (hostVal) cliHost = hostVal;
    }
  }

  return {
    port: cliPort ?? parseValidPort(env.PORT) ?? 3000,
    host: cliHost ?? (env.HOST?.trim() || '0.0.0.0'),
  };
}
