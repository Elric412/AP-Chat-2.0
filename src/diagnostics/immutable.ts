/**
 * Immutable-object boundary helpers.
 *
 * AP-Chat deliberately deep-freezes context snapshots, profiles and memory.
 * When one of those domain objects must cross into a consumer that mutates
 * its payload (a provider SDK request DTO, for example), the boundary owns a
 * fresh mutable copy. These helpers never unfreeze or mutate the source.
 */

export const IMMUTABLE_MUTATION_PATTERN =
  /Cannot assign to read only property|Cannot add property|object is not extensible|not extensible|read[- ]?only property/i;

export function isImmutableMutationError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : '';
  return IMMUTABLE_MUTATION_PATTERN.test(message);
}

export function extractMutationProperty(error: unknown): string | null {
  const message = error instanceof Error
    ? error.message
    : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : typeof error === 'string' ? error : '';
  const match = message.match(/(?:Cannot assign to read only property|Cannot add property|Cannot delete property)\s+['"]([^'"]+)['"]/i)
    ?? message.match(/property\s+['"]([^'"]+)['"]/i);
  return match?.[1] ?? null;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Build a mutable DTO from a possibly frozen plain payload. The caller owns
 * the result; the source keeps all of its immutability guarantees.
 */
export function toMutableDto<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  const clone = (input: unknown): unknown => {
    if (input === null || input === undefined) return input;
    const kind = typeof input;
    if (kind !== 'object') return input;
    const object = input as object;
    const cached = seen.get(object);
    if (cached !== undefined) return cached;

    if (Array.isArray(input)) {
      const out: unknown[] = [];
      seen.set(object, out);
      for (const item of input) out.push(clone(item));
      return out;
    }
    if (input instanceof Date) return new Date(input.getTime());
    if (input instanceof Map) {
      const out = new Map<unknown, unknown>();
      seen.set(object, out);
      for (const [k, v] of input.entries()) out.set(clone(k), clone(v));
      return out;
    }
    if (input instanceof Set) {
      const out = new Set<unknown>();
      seen.set(object, out);
      for (const v of input.values()) out.add(clone(v));
      return out;
    }
    if (!isPlainObject(object)) {
      // Non-plain instances (AbortSignal, stream objects, class DTOs) are
      // shared by reference; only plain data is copied at this boundary.
      return input;
    }
    const out: Record<string, unknown> = {};
    seen.set(object, out);
    for (const key of Object.keys(object as Record<string, unknown>)) {
      out[key] = clone((object as Record<string, unknown>)[key]);
    }
    return out;
  };
  return clone(value) as T;
}

export interface PropertyDescriptorSummary {
  present: boolean;
  own: boolean;
  onPrototype: boolean;
  writable?: boolean;
  configurable?: boolean;
  enumerable?: boolean;
}

export interface ObjectStructureSummary {
  label: string;
  found: boolean;
  frozen: boolean;
  sealed: boolean;
  extensible: boolean;
  kind: 'object' | 'array' | 'function' | 'other' | 'missing';
  ownKeyCount: number;
  constructorName: string;
  input?: PropertyDescriptorSummary;
}

export function summarizeObjectStructure(value: unknown, label: string): ObjectStructureSummary {
  const missing: ObjectStructureSummary = {
    label,
    found: false,
    frozen: false,
    sealed: false,
    extensible: false,
    kind: 'missing',
    ownKeyCount: 0,
    constructorName: 'undefined',
  };
  if (value === null || value === undefined) return missing;
  if (typeof value !== 'object' && typeof value !== 'function') {
    return {
      label,
      found: false,
      frozen: false,
      sealed: false,
      extensible: false,
      kind: 'other',
      ownKeyCount: 0,
      constructorName: typeof value,
    };
  }
  const object = value as object;
  const kind: ObjectStructureSummary['kind'] = Array.isArray(value)
    ? 'array'
    : typeof value === 'function'
      ? 'function'
      : 'object';
  const proto = Object.getPrototypeOf(object) as object | null;
  const ownDescriptor = Object.getOwnPropertyDescriptor(object, 'input');
  const protoDescriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'input') : undefined;
  const descriptor = ownDescriptor ?? protoDescriptor;
  const summary: ObjectStructureSummary = {
    label,
    found: true,
    frozen: Object.isFrozen(object),
    sealed: Object.isSealed(object),
    extensible: Object.isExtensible(object),
    kind,
    ownKeyCount: object ? Object.keys(object).length : 0,
    constructorName: (proto?.constructor as { name?: string } | undefined)?.name ?? 'null-prototype',
  };
  if (descriptor) {
    summary.input = {
      present: true,
      own: Boolean(ownDescriptor),
      onPrototype: Boolean(!ownDescriptor && protoDescriptor),
      writable: descriptor.writable,
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
    };
  }
  return summary;
}

export interface ImmutableBoundaryInput {
  label: string;
  value: unknown;
}

export interface ImmutableCaptureMeta {
  component: string;
  operation: string;
  stage?: string;
  runId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  provider?: string | null;
  model?: string | null;
  toolName?: string | null;
  toolCallId?: string | null;
  boundaries?: ImmutableBoundaryInput[];
}

export interface ImmutableCapture {
  immutableMutation: boolean;
  property: string | null;
  boundaries: ObjectStructureSummary[];
}

/**
 * Structural, privacy-safe capture for an immutable-mutation failure.
 * Only shape/descriptor facts are collected — never payload values.
 */
export function captureImmutableMutation(error: unknown, meta: ImmutableCaptureMeta): ImmutableCapture | null {
  if (!isImmutableMutationError(error)) return null;
  return {
    immutableMutation: true,
    property: extractMutationProperty(error),
    boundaries: (meta.boundaries ?? []).slice(0, 12).map((entry) => summarizeObjectStructure(entry.value, entry.label)),
  };
}
