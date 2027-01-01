// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { getLocalStorage, getSessionStorage } from '../lib/safe-storage';
import {
  clearDesignSelection,
  getProjectDesignSelection,
  rememberDesignSelection,
} from '../design-systems/session-repo';

const originalSession = Object.getOwnPropertyDescriptor(window, 'sessionStorage');

function makeStorageThrow(): void {
  Object.defineProperty(window, 'sessionStorage', {
    configurable: true,
    get() {
      throw new DOMException(
        "Failed to read the 'sessionStorage' property from 'Window': The document is sandboxed and lacks the 'allow-same-origin' flag.",
        'SecurityError',
      );
    },
  });
}

afterEach(() => {
  if (originalSession) Object.defineProperty(window, 'sessionStorage', originalSession);
  else Reflect.deleteProperty(window, 'sessionStorage');
});

describe('safe storage access', () => {
  it('returns null instead of throwing when the sessionStorage getter is blocked', () => {
    makeStorageThrow();
    expect(getSessionStorage()).toBeNull();
    expect(getLocalStorage()).not.toBeNull();
  });

  it('keeps design selection helpers working in a sandboxed document', () => {
    makeStorageThrow();
    expect(() => rememberDesignSelection('conv-1', { id: 'd1', contentHash: 'h1' })).not.toThrow();
    expect(getProjectDesignSelection('conv-1')).toBeNull();
    expect(() => clearDesignSelection('conv-1')).not.toThrow();
  });
});
