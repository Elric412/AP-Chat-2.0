/**
 * One deterministic skill-id rule for browser and server built-in discovery.
 *
 * Existing `.agents/skills` skills keep their legacy `skill-<name>` ids. A
 * first-party package namespaces each skill by package id, and a standalone
 * built-in skill uses its directory name as its stable slug.
 */

export function slugifyBuiltinIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';
}

export function resolveBuiltinSkillId(input: { packageId?: string; dirName: string }): string {
  const skillSlug = slugifyBuiltinIdentifier(input.dirName);
  if (!input.packageId) return `skill-${skillSlug}`;
  return `skill-${slugifyBuiltinIdentifier(input.packageId)}-${skillSlug}`;
}
