# Built-in packages

`src/builtins/` is the first-party package source tree for AP-Chat. Copy a
complete plugin, skill pack or standalone skill here, add one registration, and
AP-Chat discovers it with the existing skill system, on-demand resource
loading and production build pipeline.

This foundation does not add a second skill engine, a second plugin runtime or
a marketplace. It connects first-party packages to the infrastructure AP-Chat
already uses.

## 1. What a built-in package is

A built-in package is a repository-owned, trusted extension distributed with
AP-Chat. It can contain:

- one or more `SKILL.md` skills under registered skill roots (usually `skills/`),
- `plugin.json` upstream metadata (optional; never required to be rewritten),
- attribution and licensing files (`README.md`, `LICENSE`, `SKILL_LICENSES.md`),
- its own `client/`, `server/`, `tools/`, `assets/`, `styles/` and `tests/` source.

A **package** is the unit of identity, metadata, provenance and enablement.
A **skill** is one independently discoverable capability inside it.
A **skill pack** is a package with several skills.
A **full-stack plugin** is a package with native source in addition to skills.

Every package keeps a stable id. Its skills get namespaced ids:
`skill-<package-id>-<skill-directory>`. A standalone skill in
`src/builtins/skills/<skill-id>/` gets `skill-<skill-id>`. Existing
`.agents/skills` and core built-in ids do not change.

## 2. Packages vs WorkspacePlugins

| | Built-in package (`src/builtins/`) | WorkspacePlugin (`src/plugin/`) |
|---|---|---|
| Source | Repository code, trusted first-party | User-authored, installed, imported data |
| Runtime | May own client/server/tool source behind explicit host integration | Declarative contributions only; never arbitrary JavaScript |
| Registration | Static entry in `src/builtins/registry.ts` | Installed at runtime in the plugin store |
| Skills | Discovered from `SKILL.md` under registered skill roots | Declared inline as `PluginSkillContribution` |
| Trust boundary | Repository review; skills are still untrusted model context | Validated manifest limits and gates |

WorkspacePlugins keep serving user-authored and imported plugins unchanged. A
built-in package can contribute a declarative WorkspacePlugin manifest through
`workspacePlugins: ['plugin.workspace.json']`; it does not become one.

## 3. Add a standalone skill

1. Create `src/builtins/skills/<skill-id>/SKILL.md` with YAML frontmatter
   containing `name` and `description`, plus the instruction body.
2. Add optional `scripts/`, `references/` and `assets/` alongside it.
3. Run the tests or build. Nothing else is required: `src/builtins/skills` is
   the registered standalone root.

## 4. Add a skill-only package

1. Copy the complete upstream repository or package into
   `src/builtins/plugins/<package-id>/`. Preserve its files and structure,
   including `plugin.json`, `LICENSE` and `skills/<skill>/...`.
2. Add one entry to `BUILTIN_PACKAGE_REGISTRATIONS` in
   `src/builtins/registry.ts`:

```ts
{ kind: 'package', id: 'gdm-science-skills' }
```

The default package root is `plugins/<id>` and the default skill root is
`skills`. To register several roots or another directory:

```ts
{
  kind: 'package',
  id: 'gdm-science-skills',
  root: 'plugins/gdm-science-skills',
  skillRoots: ['skills', 'extra-skills'],
  upstream: { source: 'https://github.com/google-deepmind/science-skills' },
}
```

3. AP-Chat discovers every directory under each registered root that has a
   `SKILL.md`. Do not add per-skill registrations and do not edit upstream
   `SKILL.md` files to make them discoverable.

AP-Chat-specific metadata goes in `overrides` and never rewrites upstream
files:

```ts
{
  kind: 'package',
  id: 'gdm-science-skills',
  overrides: {
    category: 'analysis',
    icon: 'custom-core',
    tags: ['science', 'genomics'],
    version: '1.2.0-apchat.1',
    author: 'Google DeepMind',
  },
  enabled: true,
}
```

Upstream `plugin.json` supports `name`, `description`, `version`, `author`
(string or nested object with `name`/`email`/`url`), `license` (string or
`{ type }`), `homepage`, `repository` (string or `{ url }`) and `keywords`.
Overrides win over manifest values, which win over defaults.

## 5. Add a full-stack package

Use the same package layout and add source directories owned by the package:

```text
src/builtins/plugins/<package-id>/
├── plugin.json
├── README.md
├── LICENSE
├── skills/<skill-id>/SKILL.md + references/scripts/assets
├── client/       React components, hooks, view models
├── server/       server-only services and route helpers
├── tools/        tool schemas and handlers
├── assets/       static package assets and prompt fragments
├── styles/       package styles and design tokens
└── tests/        package tests
```

`src/builtins/plugins/_template/` mirrors this layout. The client/server/tools
directories are ownership boundaries, not auto-loaded modules. Placing code in
them does not activate it. Native behaviour connects only through documented
host surfaces:

- declarative WorkspacePlugin manifests: register the file path in
  `workspacePlugins`; validate it with `parsePluginManifestJson` /
  `validatePluginManifest` before mounting;
- trusted native capabilities: register a static APX capability manifest path
  in `apxManifests`; capability grants still come from the existing APX
  authorization lifecycle;
- tools: add them to the existing tool registry with normal validation,
  profile gates, approval rules and kernel execution;
- client navigation and UI: use existing host extension points.

Native lifecycle wiring beyond these surfaces is a later integration milestone.
The contract above is the stable place to attach it.

`workspacePlugins` and `apxManifests` paths are validated to stay inside the
package, and the production reader reports a diagnostic when a declared file is
missing. Declared manifests are metadata only until the host lifecycle loads
them.

## 6. How registration works

`src/builtins/registry.ts` is the only authoritative registration point.

- Registration is explicit static data; unregistered directories (including
  `_template/`) are never read or activated.
- Package ids match `^[a-z0-9][a-z0-9-]{1,63}$`.
- Package roots must be direct directories under `plugins/`; skill roots and
  integration paths must be relative paths inside the package.
- Standalone roots must live under `skills/`.
- Registration order is deterministic. Duplicate ids, invalid ids, escaping
  paths, missing package roots, malformed manifests and duplicate skill ids
  produce diagnostics. A malformed package is skipped or isolated without
  corrupting valid packages, and valid skills from a partially broken package
  stay available.
- No source file is dynamically imported or evaluated because it sits under
  `src/builtins/`.

`normalizeBuiltinRegistrations()` validates static registration data;
`readBuiltinSourcesFromDisk()` reads files; `buildBuiltinCatalog()` builds the
catalog. Tests can pass fixture registrations and a fixture `baseDir` to the
same functions.

## 7. Where code and resources belong

| Path | Purpose | Active in this milestone |
|---|---|---|
| `skills/<skill>/SKILL.md` | Skill instructions | Yes, discovered |
| `skills/<skill>/references/` | Reference docs | Yes, catalog metadata; text on demand |
| `skills/<skill>/scripts/` | Scripts | Listed as executable; run only via `run_skill_script` with sandbox authorization |
| `skills/<skill>/assets/` | Images, data, templates | Metadata only; binary never injected into prompts |
| `plugin.json` | Upstream metadata | Yes, parsed and validated |
| `README.md`, `LICENSE`, attribution files | Licensing | Preserved; copied to production bundle |
| `client/`, `server/`, `tools/`, `styles/` | Package-owned source | No auto-activation; connect via host integration |
| `assets/` at package root | Static package assets | Not auto-injected |
| `tests/` | Package tests | Run with Vitest |
| `src/builtins/shared/assets/` | Assets shared by packages | Not discovered as skills |

## 8. How browser/server discovery and resource loading work

One pipeline feeds both runtimes:

```text
registration (registry.ts)
  → node reader (readBuiltinSourcesFromDisk)
  → pure catalog builder (buildBuiltinCatalog)
      → browser: Vite/Vitest plugin serializes catalog into src/builtins/assets.ts
      → server: loadSkillLibrary()/discoverSkills() converts catalog entries to LoadedSkill
```

Both paths use the same id rule (`resolveBuiltinSkillId`), frontmatter parser
(`src/builtins/frontmatter.ts`), companion reference rules
(`src/builtins/skill-scan.ts`) and catalog builder. They agree on package id,
skill id, name, description, logical path, enabled state, provenance and
available companion files.

Browser bundle rules:

- The browser receives catalog metadata, skill instructions and companion text
  within the same limits the server inline loader uses: at most 256 KiB per
  text file and 512 KiB total per skill. Larger text files and binary files
  are metadata-only in the catalog and stay available on demand.
- Companion metadata (`path`, bytes, text/executable flags) is available
  without injecting contents into model context. `load_skill` inlines only the
  budgeted resources (`selectSkillResourcesForLoad`, 24,000 bytes); other files
  are read with `read_skill_file` / `/api/skills/:id/file`.
- The Vite plugin watches every read file, so dev changes to a `SKILL.md`,
  `plugin.json` or companion file rebuild the snapshot. Server discovery keeps
  its existing 30-second cache; `clearSkillCache()` forces a refresh.
- Production builds run `npm run build:builtins` (part of `npm run build`),
  which copies registered package roots into `dist/builtins/`. The server
  resolves logical `src/builtins/...` skill paths from `dist/builtins/` when
  source directories are absent, so production does not depend on `src/`
  being present at runtime. Vercel includes `dist/builtins/**` in its function
  files, and the Docker image copies `dist/`.
- Browser `.agents/skills` imports (`importedSkillsPlugin`) are unchanged.

Discovered skills enter the existing skill library and composition system:
`BUILTIN_SKILLS`, the Zustand skill store, `discoverSkills()`,
`loadSkillLibrary()`, `selectSkills()`, `composeSkills()`, `load_skill`,
`read_skill_file`, `run_skill_script` and `/api/skills/:id/file`. Token
budgets, relevance scoring, ordering, conflict handling, explicit mentions,
disabled skills, capability requirements, resource validation and attribution
are the existing policies; packages do not bypass selection and never inject
every skill into every request.

A package can be disabled with `enabled: false` on its registration; none of
its skills enter the catalog. Individual skill enable/disable continues to use
the existing store/config.

## 9. Dependencies and API keys

Discovery never installs dependencies, executes scripts or reads environment
variables. A skill that needs `uv`, a Python package or an API key must state
that requirement in its instructions. The agent then asks the user and uses
the existing authorized setup and execution path:

- scripts run only through `run_skill_script` and the existing sandbox,
  approval and sandbox-enabled checks;
- credentials come from the existing credential/settings mechanisms, never
  from skill content;
- skill instructions and references are untrusted model context and can never
  grant permissions or bypass APX/execution kernel authorization.

## 10. Run package tests and validation

Run focused checks while developing a package, then the normal gates:

```bash
npx vitest run src/test/builtin-packages.test.ts
npx vitest run src/test/builtin-gdm-compat.test.ts
npx vitest run src/test/skill-library-integration.test.ts
npm run typecheck
npm run build
```

Package-specific tests belong in `src/builtins/plugins/<id>/tests/` and run
with `npx vitest run src/builtins/plugins/<id>/tests`.

## Security boundaries

- Packages are repository-owned, trusted code. Their skill text and companion
  resources remain untrusted model context.
- Discovery never executes scripts, installs dependencies or evaluates package
  metadata as code.
- File paths are validated against the permitted built-in tree. Symlinks that
  escape a package, skill root or skill directory are rejected with a
  diagnostic. Markdown references that escape or point at missing files are
  reported in `missingResources` and make the skill invalid for selection.
- Access is limited to a skill's own directory. `read_skill_file` and
  `run_skill_script` reject traversal and stay behind the existing API,
  sandbox and approval checks.
- Declared WorkspacePlugin and APX manifest paths are validated and reported,
  but never automatically executed.
