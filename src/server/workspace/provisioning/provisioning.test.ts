import { describe, expect, it } from 'vitest';
import { satisfiesVersion, selectHighestVersion } from './version';
import { detectProjectRequirements } from './detection';
import { backendProvisioningCapabilities } from './manager';

describe('environment provisioning primitives', () => {
  it('compares semantic versions and ranges', () => {
    expect(satisfiesVersion('22.5.0', '>=18')).toBe(true);
    expect(satisfiesVersion('1.2.22', '>=2')).toBe(false);
    expect(selectHighestVersion(['20.0.0', '22.5.0', '24.2.1'], '>=18')).toBe('24.2.1');
  });

  it('detects no runtime for a plain HTML task', () => {
    const project = detectProjectRequirements({}, 'Build a plain HTML and CSS landing page.');
    expect(project.runtimes).toEqual([]);
    expect(project.packageManager).toBeNull();
  });

  it('detects Node and Vite intent for a React task', () => {
    const project = detectProjectRequirements({}, 'Create a React application using Vite.');
    expect(project.runtimes.some((runtime) => runtime.name === 'node')).toBe(true);
    expect(project.frameworks).toContain('react');
    expect(project.frameworks).toContain('vite');
  });

  it('reports backend capabilities honestly', () => {
    const local = backendProvisioningCapabilities('local', 'restricted');
    const remote = backendProvisioningCapabilities('remote', 'restricted');
    expect(local.managedRuntimeInstall).toBe(true);
    expect(remote.managedRuntimeInstall).toBe(false);
  });
});