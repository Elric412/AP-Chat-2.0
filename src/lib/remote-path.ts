/**
 * Paths that arrive from a remote relay are untrusted. Only relative POSIX
 * paths without traversal segments are allowed, so a hostile or buggy relay
 * cannot write outside the sandbox namespace or overwrite an artifact id.
 */

export const MAX_REMOTE_PATH_LENGTH = 512;

export function safeRemotePath(value: string): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REMOTE_PATH_LENGTH) return null;
  // Control characters, backslashes and absolute/drive-qualified paths are out.
  for (const char of value) {
    if (char === '\\' || char.charCodeAt(0) < 0x20) return null;
  }
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return null;
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return value;
}
