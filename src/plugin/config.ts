/**
 * Versioned, schema-validated plugin configuration.
 *
 * Configuration lives beside the manifest, never inside it. Credentials are
 * references resolved by the host credential infrastructure, never values
 * persisted here.
 */

import type {
  PluginConfigField,
  PluginConfigSchema,
  PluginConfigValue,
  WorkspacePlugin,
} from './types';

export interface PluginConfigValidation {
  ok: boolean;
  errors: string[];
  values: Record<string, PluginConfigValue>;
  /** Keys that changed a value marked restartRequired. */
  restartRequiredKeys: string[];
}

function expectedType(field: PluginConfigField): string {
  if (field.type === 'number') return 'number';
  if (field.type === 'boolean') return 'boolean';
  if (field.type === 'credential-ref') return 'credential reference';
  return 'string';
}

function valueMatches(field: PluginConfigField, value: PluginConfigValue): boolean {
  if (field.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (field.type === 'boolean') return typeof value === 'boolean';
  if (field.type === 'string') return typeof value === 'string' && value.length <= 2_000;
  if (field.type === 'credential-ref') {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/.test(value);
  }
  return false;
}

/** Apply declarative migrations in version order, then defaults. */
export function migratePluginConfig(
  schema: PluginConfigSchema,
  stored: unknown,
): Record<string, unknown> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  let values: Record<string, unknown> = { ...(stored as Record<string, unknown>) };
  let version = typeof (values as { __version?: unknown }).__version === 'number'
    ? ((values as { __version: number }).__version)
    : 1;
  delete values.__version;
  const migrations = [...(schema.migrations ?? [])].sort((a, b) => a.from - b.from);
  let progressed = true;
  while (progressed && version < schema.version) {
    progressed = false;
    const migration = migrations.find((entry) => entry.from === version);
    if (!migration) break;
    if (migration.rename) {
      for (const [from, to] of Object.entries(migration.rename)) {
        if (from in values && !(to in values)) {
          values[to] = values[from];
          delete values[from];
        }
      }
    }
    if (migration.defaults) {
      for (const [key, value] of Object.entries(migration.defaults)) {
        if (!(key in values)) values[key] = value;
      }
    }
    version = migration.to;
    progressed = true;
  }
  if (version !== schema.version) {
    // Leave values untouched; validation reports required fields that are still
    // missing instead of guessing a newer schema's meaning.
    values = { ...values };
  }
  return values;
}

export function defaultPluginConfig(schema: PluginConfigSchema): Record<string, PluginConfigValue> {
  const values: Record<string, PluginConfigValue> = {};
  for (const [name, field] of Object.entries(schema.fields)) {
    if (field.default !== undefined) values[name] = field.default;
  }
  return values;
}

export function validatePluginConfig(
  schema: PluginConfigSchema,
  raw: unknown,
  options: { storedVersion?: number } = {},
): PluginConfigValidation {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
  const migrated = migratePluginConfig(schema, {
    ...input,
    ...(options.storedVersion !== undefined ? { __version: options.storedVersion } : {}),
  });
  const errors: string[] = [];
  const values: Record<string, PluginConfigValue> = {};
  const restartRequiredKeys: string[] = [];

  for (const [name, field] of Object.entries(schema.fields)) {
    let value = migrated[name];
    if (value === undefined) value = field.default;
    if (value === undefined) {
      if (field.required) errors.push(`config field "${name}" is required`);
      continue;
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      errors.push(`config field "${name}" must be a ${expectedType(field)}`);
      continue;
    }
    if (!valueMatches(field, value)) {
      errors.push(`config field "${name}" must be a ${expectedType(field)}`);
      continue;
    }
    if (field.enum && !field.enum.includes(value)) {
      errors.push(`config field "${name}" must be one of ${field.enum.map((entry) => JSON.stringify(entry)).join(', ')}`);
      continue;
    }
    if (field.restartRequired && raw && typeof raw === 'object' && name in (raw as Record<string, unknown>)) {
      const previous = input[name];
      if (previous !== undefined && previous !== value) restartRequiredKeys.push(name);
    }
    values[name] = value;
  }

  for (const key of Object.keys(input)) {
    if (!(key in schema.fields)) {
      errors.push(`unknown config field "${key}"`);
    }
  }

  return { ok: errors.length === 0, errors, values, restartRequiredKeys };
}

export function configForManifest(
  manifest: WorkspacePlugin,
  raw: unknown,
  storedVersion?: number,
): PluginConfigValidation {
  if (!manifest.config) {
    const errors: string[] = [];
    if (raw && typeof raw === 'object' && Object.keys(raw as Record<string, unknown>).length > 0) {
      errors.push(`plugin "${manifest.id}" does not declare configuration fields`);
    }
    return { ok: errors.length === 0, errors, values: {}, restartRequiredKeys: [] };
  }
  return validatePluginConfig(manifest.config, raw, { storedVersion });
}
