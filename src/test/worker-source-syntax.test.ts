/**
 * Regression tests for the blob-backed sandbox workers.
 *
 * These sources are strings compiled by the browser, never by our build, so a
 * typo inside them ships silently and only fails in the user's browser. That is
 * not hypothetical: `PYTHON_WORKER_SOURCE` once fenced its embedded Python with
 * an escaped backtick, which `String.raw` kept, so the blob failed to parse
 * ("Uncaught SyntaxError: Invalid or unexpected token") and the Python sandbox
 * could never boot. Parsing each source here catches that class at build time.
 */
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { JS_WORKER_SOURCE } from '../sandbox/js-worker-source';
import { PYTHON_WORKER_SOURCE } from '../sandbox/python-worker-source';
import { PTC_WORKER_SOURCE } from '../intelligence/ptc/worker-source';

const SOURCES: Array<[string, string]> = [
  ['JavaScript sandbox worker', JS_WORKER_SOURCE],
  ['Python sandbox worker', PYTHON_WORKER_SOURCE],
  ['PTC worker', PTC_WORKER_SOURCE],
];

describe('blob worker sources', () => {
  it.each(SOURCES)('%s parses as JavaScript', (_name, source) => {
    expect(() => new vm.Script(source)).not.toThrow();
  });

  it('keeps the embedded Python fence intact rather than emitting a stray backslash', () => {
    // The blob is plain JS with the Python fenced by real backticks; an escaped
    // one used to survive `String.raw` and leave a backslash in the script.
    expect(PYTHON_WORKER_SOURCE).toContain('py.runPythonAsync(String.raw`');
    expect(PYTHON_WORKER_SOURCE).not.toContain('\\`');
  });
});
