// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  REQUIRED_ISOLATION_CONTROLS,
  authorizeGeneratedCode,
  codegenPolicy,
  preferDeclarativeComposition,
} from '../execution/codegen-policy';

describe('generated-code policy', () => {
  it('stays closed in this build', () => {
    const policy = codegenPolicy();
    expect(policy.enabled).toBe(false);
    expect(policy.isolation).toBe('none');
    expect(policy.reason).toContain('not a security boundary');
  });

  it('cannot be opened by an environment variable', () => {
    process.env.AP_EXECUTION_GENERATED_CODE = 'true';
    expect(codegenPolicy().enabled).toBe(false);
    delete process.env.AP_EXECUTION_GENERATED_CODE;
  });

  it('denies authorization and points at declarative composition', () => {
    const decision = authorizeGeneratedCode({ capabilityId: 'whatever' });
    expect(decision.allowed).toBe(false);
    expect(preferDeclarativeComposition()).toContain('Compose existing capabilities');
  });

  it('states the controls that must exist before the gate opens', () => {
    expect(REQUIRED_ISOLATION_CONTROLS.length).toBeGreaterThanOrEqual(10);
    expect(REQUIRED_ISOLATION_CONTROLS.join(' ')).toContain('not a Node worker');
    expect(REQUIRED_ISOLATION_CONTROLS.join(' ')).toContain('operator approval');
  });
});
