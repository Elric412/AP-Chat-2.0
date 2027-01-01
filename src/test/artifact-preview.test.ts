// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { withPreviewPolicy } from '../lib/artifact-preview';

describe('artifact preview policy', () => {
  it('injects CSP without storage shim by default (SVG mode)', () => {
    const html = withPreviewPolicy('<svg></svg>');
    expect(html).toContain('Content-Security-Policy');
    expect(html).not.toContain('localStorage');
  });

  it('injects isolated storage shim before artifact scripts when enabled', () => {
    const html = withPreviewPolicy('<!DOCTYPE html><html><head><title>App</title></head><body><script>localStorage.setItem("k","v")</script></body></html>', {
      enableStorageShim: true,
    });
    const shimPos = html.indexOf('__ap_probe__');
    const appScriptPos = html.indexOf('localStorage.setItem("k","v")');
    expect(shimPos).toBeGreaterThan(-1);
    expect(shimPos).toBeLessThan(appScriptPos);
  });
});
