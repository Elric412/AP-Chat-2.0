/**
 * UI bridge security: contributions are permission-filtered, commands must be
 * declared by the same instance, and unregistering removes both.
 */

import { describe, expect, it } from 'vitest';
import { ApxUiBridge } from '../apx/ui';
import { scopePath } from '../apx/scopes';
import { APP_SCOPE } from './apx-fixtures';
import type { PermissionGrant, UiContribution } from '../apx/types';

const NOW = Date.now();
const PATH = scopePath(APP_SCOPE);
const CONTRIBUTIONS: UiContribution[] = [
  { id: 'echo-settings', kind: 'settings-page', title: 'Echo settings', commandId: 'echo.run' },
];

function grant(permission: 'ui.contribute' | 'capability.invoke', revokedAt: number | null = null): PermissionGrant {
  return {
    id: `grant_${permission}`,
    instanceId: 'inst_ui',
    pluginId: 'apx.ui',
    permission,
    scopePath: PATH,
    grantedBy: 'tester',
    grantedAt: NOW,
    expiresAt: null,
    revokedAt,
  };
}

describe('UI bridge', () => {
  it('hides and refuses contributions without a live ui.contribute grant', async () => {
    const bridge = new ApxUiBridge();
    bridge.register('inst_ui', 'apx.ui', CONTRIBUTIONS);
    let called = 0;
    bridge.registerCommand('inst_ui', 'echo.run', () => {
      called += 1;
      return 'ran';
    });

    const context = { instanceId: 'inst_ui', scopePath: PATH, grants: [grant('capability.invoke')], now: NOW };
    expect(bridge.list(context)).toEqual([]);
    const denied = await bridge.invokeCommand('echo.run', {}, context, {
      config: () => ({}),
      invokeCapability: async () => null,
      log: () => undefined,
    });
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('ui.contribute');
    expect(called).toBe(0);

    const revoked = {
      ...context,
      grants: [grant('ui.contribute', NOW - 1)],
    };
    expect(bridge.list(revoked)).toEqual([]);
  });

  it('runs only declared commands and removes everything on unregister', async () => {
    const bridge = new ApxUiBridge();
    bridge.register('inst_ui', 'apx.ui', CONTRIBUTIONS);
    expect(() => bridge.registerCommand('inst_ui', 'not.declared', () => null)).toThrow(/not declared/);

    bridge.registerCommand('inst_ui', 'echo.run', (args) => ({ echoed: args.text }));
    const context = {
      instanceId: 'inst_ui',
      scopePath: PATH,
      grants: [grant('ui.contribute')],
      now: NOW,
    };
    expect(bridge.list(context)).toHaveLength(1);
    const result = await bridge.invokeCommand('echo.run', { text: 'hi' }, context, {
      config: () => ({}),
      invokeCapability: async () => null,
      log: () => undefined,
    });
    expect(result).toEqual({ ok: true, result: { echoed: 'hi' } });

    bridge.unregister('inst_ui');
    expect(bridge.list(context)).toEqual([]);
    expect(bridge.hasCommand('inst_ui', 'echo.run')).toBe(false);
  });
});
