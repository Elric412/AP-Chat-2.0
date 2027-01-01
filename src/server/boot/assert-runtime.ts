/**
 * Runtime guard.
 *
 * Static imports are hoisted, so `src/execution/store.ts` would load
 * `node:sqlite` before any check written below it could run. The check is
 * therefore a side-effect-free module imported *first* by the server entry:
 * on Node < 22.13 the process then fails with one actionable sentence instead
 * of `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`.
 */

export const MINIMUM_NODE: readonly [number, number] = [22, 13];

export function isSupportedNode(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [minMajor, minMinor] = MINIMUM_NODE;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

export function assertRuntime(version: string = process.versions.node): void {
  if (!isSupportedNode(version)) {
    throw new Error(
      `Node >= ${MINIMUM_NODE.join('.')} is required (found ${version}). `
      + 'The execution kernel uses node:sqlite, which does not exist on older versions. '
      + 'Use the Active LTS release from nodejs.org.',
    );
  }
}
