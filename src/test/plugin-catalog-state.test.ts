import { describe, expect, it } from 'vitest';
import {
  catalogWithInstallState,
  initPluginRuntime,
  installCatalogPlugin,
  pluginCommands,
  pluginPanels,
  pluginSkills,
  setPluginEnabled,
} from '../plugin/runtime';

describe('plugin catalog state', () => {
  it('reports an installed plugin as active, and a disabled one as installed-but-not-active', () => {
    initPluginRuntime();
    expect(installCatalogPlugin('research-brief').ok).toBe(true);
    expect(pluginSkills().length).toBeGreaterThan(0);
    expect(pluginCommands().length).toBeGreaterThan(0);
    expect(pluginPanels().length).toBeGreaterThan(0);

    const installed = catalogWithInstallState().find((entry) => entry.id === 'research-brief');
    expect(installed?.installed).toBe(true);
    expect(installed?.active).toBe(true);

    // Disabling withdraws the contributions; the catalog must not still claim
    // the plugin is simply "Installed" and offer no way back.
    expect(setPluginEnabled('research-brief', false).ok).toBe(true);
    const disabled = catalogWithInstallState().find((entry) => entry.id === 'research-brief');
    expect(disabled?.installed).toBe(true);
    expect(disabled?.active).toBe(false);
    expect(pluginSkills().some((skill) => skill.tags.includes('research-brief'))).toBe(false);
  });
});
