/**
 * Server sandbox runner for capability validation.
 *
 * Two facts are kept separate on purpose:
 *
 * - The *isolation* verdict comes from the host probe (`probeSandbox`), which
 *   runs a real namespace test. A deployment must also acknowledge that this
 *   service runs inside that boundary (`AP_INTELLIGENCE_SANDBOX=os`); without
 *   both, the verdict is false and capability validation refuses to run tests.
 * - The *execution* itself uses the existing server sandbox, which runs a fresh
 *   JavaScript VM context with a cleaned environment and no host secrets.
 *
 * The VM is not an OS boundary, so a host that cannot show one never gets a
 * passing validation. Nothing here upgrades a capability by assertion.
 */

import { probeSandbox } from '../../harness/permissions';
import { serverSandbox } from '../sandbox/server-sandbox-manager';
import { uuidv7 } from '../../lib/uuid';
import type { SandboxRunner, SandboxRunRequest, SandboxTestResult } from '../../intelligence-os/capability';
import type { IsolationVerdict } from '../../intelligence-os/types';

/** A capability source defines `run(input)` (or a default export). */
function harness(source: string, input: Readonly<Record<string, string | number | boolean>>): string {
  const body = source.replace(/^\s*export\s+(default\s+)?/gm, '');
  return [
    body,
    `const __input = ${JSON.stringify(input)};`,
    'const __entry = typeof run === "function" ? run : (typeof main === "function" ? main : null);',
    'if (!__entry) { console.log(JSON.stringify({ ok: false, detail: "capability source defines no run(input) function" })); }',
    'else {',
    '  try {',
    '    await __entry(__input);',
    '    console.log(JSON.stringify({ ok: true, detail: "returned without throwing" }));',
    '  } catch (error) {',
    '    console.log(JSON.stringify({ ok: false, detail: String(error && error.message ? error.message : error) }));',
    '  }',
    '}',
  ].join('\n');
}

export class ServerSandboxRunner implements SandboxRunner {
  isolation(): IsolationVerdict {
    const probe = probeSandbox();
    const acknowledged = process.env.AP_INTELLIGENCE_SANDBOX === 'os';
    if (!probe.enforced) {
      return { isolated: false, detail: `${probe.detail} Capability tests do not run without OS isolation.` };
    }
    if (!acknowledged) {
      return {
        isolated: false,
        detail: `${probe.detail} The host probe passed, but AP_INTELLIGENCE_SANDBOX=os is not set, so this service does not claim to be inside it.`,
      };
    }
    return { isolated: true, mechanism: probe.adapter, detail: probe.detail };
  }

  async run(request: SandboxRunRequest): Promise<SandboxTestResult> {
    const startedAt = Date.now();
    const result = await serverSandbox.execute({
      sessionId: `intel_cap_${uuidv7().replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`,
      language: 'javascript',
      code: harness(request.source, request.test.input),
      limits: { timeoutMs: Math.min(30_000, Math.max(1_000, request.specification.timeoutMs)) },
    });
    const latencyMs = Date.now() - startedAt;
    if (result.status !== 'success') {
      return { passed: false, detail: result.error ?? result.stderr.slice(0, 300) ?? `sandbox ${result.status}`, latencyMs };
    }
    const line = result.stdout
      .trim()
      .split('\n')
      .reverse()
      .find((candidate) => candidate.trim().startsWith('{'));
    let returned = false;
    let detail = 'the test produced no result';
    if (line) {
      try {
        const parsed = JSON.parse(line) as { ok?: unknown; detail?: unknown };
        returned = parsed.ok === true;
        detail = typeof parsed.detail === 'string' ? parsed.detail : detail;
      } catch {
        detail = 'the test produced an unreadable result';
      }
    }
    const passed = request.test.expected === 'succeeds' ? returned : !returned;
    return { passed, detail, latencyMs };
  }
}
