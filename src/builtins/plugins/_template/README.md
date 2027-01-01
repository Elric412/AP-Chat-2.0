# Built-in package template

Copy this directory to `src/builtins/plugins/<package-id>/`, replace the
metadata in `plugin.json`, add the package's own files, and add one entry to
`BUILTIN_PACKAGE_REGISTRATIONS` in `src/builtins/registry.ts`:

```ts
{ kind: 'package', id: '<package-id>' }
```

Until that entry exists, nothing in this directory is read or activated.

## What is operational

- `skills/<skill-id>/SKILL.md` and its companion files are discovered and
  enter the existing skill catalog, composer, `load_skill`,
  `read_skill_file` and `run_skill_script` paths.
- `plugin.json`, `README.md`, `LICENSE` and other attribution files are
  metadata and licensing files; keep upstream files unchanged.
- `client/`, `server/`, `tools/`, `assets/` and `styles/` are the package's
  own source ownership areas. AP-Chat does not auto-import or execute them.
  Connect runtime behaviour only through a documented host integration
  (declarative WorkspacePlugin manifests, APX capability manifests or the
  execution kernel), and declare it in the registration.
- `tests/` holds package-specific tests. Run them with the project Vitest
  command, for example `npx vitest run src/builtins/plugins/<package-id>/tests`.

See `src/builtins/README.md` for the full contract, resource limits and
security rules.
