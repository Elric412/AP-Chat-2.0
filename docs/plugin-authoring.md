# Authoring an AP-Chat plugin

A plugin is one package that owns its contributions: tools, skills, resources, commands, panels, prompt fragments, hooks, MCP servers, workflows and declarative UI surfaces. Child skills and resources keep their parent plugin id; they never become standalone skills.

## 1. Manifest

Set `manifestVersion: 2`. Version 1 manifests are migrated on validation. Use `validatePluginManifest` from `src/plugin/schema.ts`, the **Validate** action of the `manage_plugins` tool, or **Plugin Center → Build** before installing.

```json
{
  "manifestVersion": 2,
  "id": "docs-helper",
  "name": "Docs helper",
  "version": "1.0.0",
  "description": "Searches the team handbook and summarizes matches.",
  "category": "general",
  "permissions": [
    { "permission": "capability.invoke", "reason": "Run the plugin tool", "required": true },
    { "permission": "network.access", "reason": "Reach the handbook endpoint", "required": true },
    { "permission": "credential.reference", "reason": "Resolve the handbook token reference", "required": false }
  ],
  "contributions": {
    "tools": [{
      "kind": "http",
      "name": "handbook_search",
      "description": "Search the handbook.",
      "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } }, "required": ["q"] },
      "request": {
        "method": "GET",
        "url": "https://handbook.example.com/search?q={{input.q}}",
        "credentialRef": "vault:handbook-token"
      }
    }],
    "skills": [{ "name": "Handbook search", "description": "When to use the handbook.", "instructions": "Cite the section title." }],
    "resources": [],
    "commands": [],
    "panels": [],
    "prompt": [],
    "hooks": [{ "id": "audit-tool", "event": "tool.execution.completed", "action": { "type": "record" }, "timeoutMs": 500, "priority": 0, "failurePolicy": "continue" }],
    "ui": [{ "id": "docs-status", "kind": "status-item", "title": "Handbook", "description": "Search helper is active." }]
  }
}
```

Unknown optional fields are kept as metadata and never treated as executable behaviour. Manifest metadata never grants permission.

## 2. Permissions and secrets

- A manifest that declares permissions must declare every permission its tools, hooks, MCP servers or UI surfaces derive, including `capability.invoke`, `network.access`, `ui.contribute`, `external.integration` and `credential.reference`.
- Installing such a plugin stops in `PERMISSION_REVIEW` with the plugin disabled. Grant each required permission in Plugin Center, then enable the plugin. Enabling is not a grant.
- Store credentials only by reference (`credentialRef`, `credential-ref` config fields). A reference is an identifier, not a secret. The host resolves it through `registerPluginCredentialResolver`; unresolved credentials fail closed.
- Never put tokens in manifests, config, prompt fragments, summaries, logs or localStorage.

## 3. Configuration

Configuration lives beside the manifest under `config`, with a schema `version`, typed `fields`, defaults and optional ordered `migrations` (`rename`, `defaults`). `credential-ref` fields accept only reference ids. A field marked `restartRequired` reports that the plugin must be reloaded before the new value applies. Provide a default for a required field unless your install flow stores the value before activation.

## 4. Dependencies

Declare `dependencies: [{ "id": "base-plugin", "version": "^1.0.0", "optional": false }]`. The host resolves the graph deterministically, rejects missing required plugins, version mismatches and cycles, and reports optional plugins as warnings. Required dependencies must be active before this plugin can activate.

## 5. Lifecycle

Installation walks `DISCOVERED → VALIDATING → STAGING → DEPENDENCY_RESOLUTION → PERMISSION_REVIEW → PREPARING_ACTIVATION → ACTIVE`. Updates preflight the new manifest before withdrawing the old generation, withdraw old tools, and publish the new generation atomically; if activation fails the previous version stays active. Disabling drains in-flight invocations, runs cleanup, removes tools, skills and UI surfaces, and bumps the generation. Uninstall removes all contributions and persisted config.

Diagnostics are available with `pluginDiagnostics(pluginId)`, `pluginPlatformEvents({ pluginId })` and `pluginHealth(pluginId)`. Each event carries plugin, instance, capability, generation and invocation ids where applicable — never prompt bodies or secret values.

## 6. Resources and UI

- Resources must be plugin-relative paths. `../`, absolute paths, backslashes and NUL bytes are rejected. External and dynamic resources require `external.integration`.
- UI contributions are host-rendered declarative contracts: `settings-section`, `tool-result-renderer`, `resource-viewer`, `contextual-action` and `status-item`. They may contain a title, description and plain-text body. HTML and executable content are not part of the contract.

## 7. Hooks

Events: `plugin.activated`, `plugin.disabled`, `conversation.started`, `agent.execution.started`, `tool.invocation.requested`, `tool.execution.completed`, `resource.accessed`, `artifact.generated`, `execution.finalized`. Hooks run by descending priority with deterministic tie-breaking, each under its own timeout, with policy `continue`, `disable` or `fail`. Hook failures are classified as `timeout` or `error`; the failure observer is awaited so `disable` is committed before dispatch returns. A `fail` policy on a `tool.invocation.requested` hook blocks the tool invocation before it executes. Hooks observe; they cannot change permissions or rewrite the caller's payload. Tool-action hooks may invoke plugin-owned tools through the existing runtime.

The plugin kernel reports host state as `pending`, `activating`, `active` or `failed` (see `PluginHost` in `src/plugin/host.ts`). Asynchronous `apply()` stays `activating` until it settles; `whenSettled(name)` awaits that transition. Late completions after unmount or service loss are disposed without reviving the plugin. Host/context operations throw typed `PluginHostError` / `PluginContextError` values with stable codes while keeping the existing error message text.

## 8. Testing a plugin

```ts
import { validatePluginManifest } from '../src/plugin/schema';
import { installPlugin, grantPluginPermission, setPluginEnabled, uninstallPlugin } from '../src/plugin/runtime';

const validation = validatePluginManifest(manifest);
if (!validation.ok) throw new Error(validation.errors.join('\n'));

const installed = installPlugin(manifest, 'authoring');
for (const request of manifest.permissions ?? []) grantPluginPermission(manifest.id, request.permission);
if (installed.ok) setPluginEnabled(manifest.id, true);
// Inspect tools, execute the plugin tool, read diagnostics, then clean up.
uninstallPlugin(manifest.id);
```

Test with `npx vitest run <file>`, and validate without installing through `manage_plugins({ action: 'validate', manifest })`. Built-in, imported and authored sources carry distinct trust labels in the unified extension catalog (`src/plugin/extension-catalog.ts`); never treat an authored package as first-party code.

## 9. Benchmarks

`npm run bench:plugins` measures validation, migration, dependency resolution, collision scanning, permission derivation, hooks, activation, capability catalog generation, atomic update and disable/withdraw on synthetic manifests.
