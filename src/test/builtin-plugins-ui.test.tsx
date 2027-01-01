// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PluginCenter } from '../components/plugins/PluginCenter';
import { BuiltinPluginsSection } from '../components/plugins/BuiltinPluginsSection';
import { BUILTIN_PACKAGES } from '../builtins/catalog-bridge';
import {
  BUILTIN_ENABLEMENT_STORAGE_KEY,
  getBuiltinEnablementState,
  resetBuiltinEnablementForTests,
  setBuiltinPackageEnabled,
  setBuiltinSkillEnabled,
} from '../lib/builtin-plugin-state';

describe('Built-in plugins UI', () => {
  beforeEach(() => {
    localStorage.clear();
    resetBuiltinEnablementForTests();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows every package by exact folder name and opens its owned detail sections', () => {
    render(
      <MemoryRouter>
        <BuiltinPluginsSection />
      </MemoryRouter>,
    );
    const section = screen.getByTestId('builtin-packages-section');
    expect(within(section).getByText('K-Dense Scientific Agent Skills')).toBeTruthy();
    expect(within(section).getByText('Superpowers')).toBeTruthy();
    expect(within(section).getByText('Emil-Stack')).toBeTruthy();
    expect(within(section).getAllByRole('article')).toHaveLength(BUILTIN_PACKAGES.length);
    expect(within(section).queryByText('skill-j-space')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open K-Dense Scientific Agent Skills' }));
    expect(screen.getByTestId('builtin-package-detail')).toBeTruthy();
    expect(screen.getAllByRole('heading', { name: 'K-Dense Scientific Agent Skills' }).length).toBe(1);
    expect(screen.getByText(/Everything in this package belongs to/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Skills', level: 4 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Scripts', level: 4 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'References and documentation', level: 4 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Dependencies and requirements', level: 4 })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Integrations', level: 4 })).toBeNull();
  });

  it('integrates into the existing Plugin center and persists enablement locally', () => {
    render(
      <MemoryRouter>
        <PluginCenter />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('builtin-packages-section')).toBeTruthy();
    expect(screen.getByRole('tablist', { name: 'Plugin center sections' })).toBeTruthy();
    expect(screen.getByText('K-Dense Scientific Agent Skills')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open Superpowers' }));
    const detail = screen.getByTestId('builtin-package-detail');
    const disable = within(detail).getByRole('button', { name: /Disable package/i });
    fireEvent.click(disable);
    expect(getBuiltinEnablementState().packages.superpowers?.enabled).toBe(false);
    const stored = JSON.parse(localStorage.getItem(BUILTIN_ENABLEMENT_STORAGE_KEY) || '{}') as {
      packages?: Record<string, { enabled: boolean }>;
    };
    expect(stored.packages?.superpowers?.enabled).toBe(false);
    expect(within(detail).getByRole('button', { name: /Enable package/i })).toBeTruthy();
    expect(within(detail).getByText('Disabled')).toBeTruthy();

    const firstSwitch = within(detail).getAllByRole('switch')[0];
    expect(firstSwitch.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(firstSwitch);
    expect(firstSwitch.getAttribute('aria-checked')).toBe('false');
  });

  it('child toggles do not affect sibling controls', () => {
    const pkg = BUILTIN_PACKAGES.find((entry) => entry.owned.skills.length > 1)!;
    const [first, second] = pkg.owned.skills;
    setBuiltinPackageEnabled(pkg.id, true);
    setBuiltinSkillEnabled(pkg.id, first.id, false);
    expect(getBuiltinEnablementState().skills[first.id]?.enabled).toBe(false);
    expect(getBuiltinEnablementState().skills[second.id]).toBeUndefined();
  });
});
