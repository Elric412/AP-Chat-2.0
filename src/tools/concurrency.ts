/**
 * Resource-aware tool concurrency and lock resolution.
 *
 * A tool declares how it may run alongside other calls: freely in parallel,
 * serialized on a named resource key, or exclusively (a barrier that blocks
 * everything else). `contend` decides whether two calls' resource keys conflict.
 */

export type ExecutionConcurrency =
  | { readonly mode: "parallel" }
  | { readonly mode: "serialized"; readonly key: string }
  | { readonly mode: "exclusive" };

export type ResourceKey = string | null;

export type ResourceAccessMode = "read" | "write";

export interface ResourceLockSpec {
  readonly key: string;
  readonly mode: ResourceAccessMode;
}

/**
 * Whether a call with `key` contends with an earlier call whose resource key
 * is `earlier`. `null` never contends; `"*"` is a barrier that contends with
 * everything (and everything contends with it).
 */
export function contend(key: ResourceKey, earlier: ResourceKey): boolean {
  if (earlier === null) return false;
  if (key === null) return false;
  if (earlier === "*") return true;
  return key === earlier || key === "*";
}

export function concurrencyToResourceKey(
  concurrency: ExecutionConcurrency | undefined,
): ResourceKey {
  if (!concurrency || concurrency.mode === "parallel") return null;
  if (concurrency.mode === "exclusive") return "*";
  return concurrency.key;
}

/** Normalize a file/directory path into a canonical resource lock key. */
export function normalizeLockPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  const withoutRoot = trimmed.replace(/^\/?sandbox\/?/i, "").replace(/^\/+/, "");
  const parts: string[] = [];
  for (const part of withoutRoot.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/** True when two lock keys identify the same resource, a global wildcard, or ancestor/descendant paths. */
export function lockKeysOverlap(a: string, b: string): boolean {
  if (a === "*" || b === "*") return true;
  if (a === b) return true;
  if (a.startsWith("file:") && b.startsWith("file:")) {
    const pa = a.slice(5);
    const pb = b.slice(5);
    return pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
  }
  if ((a === "fs:tree" && b.startsWith("file:")) || (b === "fs:tree" && a.startsWith("file:"))) {
    return true;
  }
  return false;
}

export function locksConflict(a: ResourceLockSpec, b: ResourceLockSpec): boolean {
  if (!lockKeysOverlap(a.key, b.key)) return false;
  return a.mode === "write" || b.mode === "write";
}

export type ToolSideEffectLike = 'none' | 'filesystem' | 'process' | 'external' | 'idempotent' | 'non_idempotent';

/** Default static concurrency classification stored on a ToolContract. */
export function inferToolConcurrency(
  toolName: string,
  meta: { parallelSafe?: boolean; sideEffect?: ToolSideEffectLike } = {},
): ExecutionConcurrency {
  if (toolName === "reset_sandbox" || toolName === "install_package" || toolName === "pty_session") {
    return { mode: "exclusive" };
  }
  if (toolName === "write_file" || toolName === "edit_file" || toolName === "delete_file" || toolName === "create_file") {
    return { mode: "serialized", key: "fs:file" };
  }
  if (toolName === "run_code" || toolName === "run_shell") {
    return { mode: "serialized", key: "sandbox:exec" };
  }
  if (meta.parallelSafe === true) {
    return { mode: "parallel" };
  }
  if (meta.sideEffect === "none") {
    return { mode: "parallel" };
  }
  return { mode: "serialized", key: `tool:${toolName}` };
}

/** Derive fine-grained read/write resource locks and optional rate-limit domain for one tool call. */
export function resolveToolLocks(
  toolName: string,
  args: Record<string, unknown> = {},
  meta: { parallelSafe?: boolean; sideEffect?: ToolSideEffectLike } = {},
): { locks: ResourceLockSpec[]; domain?: string; isBarrier: boolean; mutating: boolean } {
  const pathArg = typeof args.path === "string"
    ? args.path
    : typeof args.file === "string"
      ? args.file
      : "";
  const normPath = pathArg ? normalizeLockPath(pathArg) : "";

  switch (toolName) {
    case "read_file":
    case "view_file":
      return {
        locks: normPath ? [{ key: `file:${normPath}`, mode: "read" }] : [],
        isBarrier: false,
        mutating: false,
      };
    case "list_files":
    case "list_dir":
    case "find_files":
    case "search_files":
      return {
        locks: [{ key: "fs:tree", mode: "read" }],
        isBarrier: false,
        mutating: false,
      };
    case "write_file":
    case "edit_file":
    case "create_file":
    case "delete_file":
      return {
        locks: normPath
          ? [{ key: `file:${normPath}`, mode: "write" }]
          : [{ key: "fs:tree", mode: "write" }],
        isBarrier: false,
        mutating: true,
      };
    case "web_search":
    case "web_open":
    case "web_find":
    case "web_research":
      return {
        locks: [],
        domain: "net:web",
        isBarrier: false,
        mutating: false,
      };
    case "run_code":
    case "run_shell": {
      // Allow explicit isolated execution hints without serializing unrelated reads or web calls.
      const workspaceKey = typeof args.cwd === "string" && args.cwd.trim()
        ? `sandbox:cwd:${normalizeLockPath(args.cwd) || "root"}`
        : "sandbox:exec";
      const readOnlyHint = args.readOnly === true;
      return {
        locks: [{ key: workspaceKey, mode: readOnlyHint ? "read" : "write" }],
        domain: "sandbox:exec",
        isBarrier: false,
        mutating: !readOnlyHint,
      };
    }
    case "reset_sandbox":
    case "install_package":
    case "pty_session":
      return {
        locks: [{ key: "*", mode: "write" }],
        isBarrier: true,
        mutating: true,
      };
    default: {
      if (meta.parallelSafe === true || meta.sideEffect === "none") {
        return { locks: [], isBarrier: false, mutating: false };
      }
      if (normPath) {
        return { locks: [{ key: `file:${normPath}`, mode: "write" }], isBarrier: false, mutating: true };
      }
      return { locks: [{ key: `tool:${toolName}`, mode: "write" }], isBarrier: false, mutating: true };
    }
  }
}