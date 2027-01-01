# Unfamiliar code: learn the real system before changing it

Models misuse APIs from memory: deprecated calls show up in a quarter to a third of completions, version-specific tasks succeed about half the time, and some suggested packages don't exist at all. The installed code is the truth; your memory is a hypothesis.

## Orient in a repository (do this in order, keep notes)

1. **Manifests and versions**: language version, dependency manifest and lockfile (`pyproject.toml`, `package.json`, `go.mod`, `Cargo.toml`, ...), build and test commands, CI config. Version lines change semantics (language editions, library majors).
2. **Project docs that state rules**: README, CONTRIBUTING, docs folder, ADRs, the repo's agent instructions. Treat stated conventions as requirements; treat descriptions of structure as claims to verify in code.
3. **Entry points and the path your change lives on**: from the entry point (route, CLI command, job, public function) follow the calls to the code you'll change. Read signatures and docstrings of neighbours before bodies.
4. **Existing patterns for the same kind of change**: find a past change similar to yours (`git log -p -S <symbol>`, a sibling feature) and copy its shape: where tests go, how errors are reported, how config and schema changes are made.
5. **Run the tests once before editing**, so you know the baseline and the command.

Navigate by symbol (`rg -n "def name|class Name|name\("`, LSP go-to-definition, find-references) and read windows around hits, not whole files top to bottom. If a search returns too much, sharpen the query instead of paging through it.

## Learn an unfamiliar library or framework

1. **Find the installed version** and read its documentation for that version (the repo's vendored docs, the package's docs, docstrings) before writing code against it.
2. **Read the source of the exact functions you'll call** in the installed package (`python -c "import x, inspect; print(inspect.getsource(x.f))"`, `node_modules/...`, `go doc`, the type stubs). Look for: what it returns, what it raises, whether it mutates its inputs, ordering and timing guarantees, thread or async safety, and defaults.
3. **Identify the framework's conventions and invariants** from its docs and the source of its core types, and follow them even where they differ from habits you know from similar tools. Framework idioms exist because other code depends on them.
4. **Probe before building.** Write a five-line script or test that calls the API the way you intend and prints or asserts the result. Confirm surprising behaviour there, not inside your feature.
5. **Use the project's or framework's own test utilities** for your tests rather than reinventing them.

## Rules

- Never call an API, flag or config key you haven't seen in the installed code or its docs for that version.
- Never add a dependency from memory; confirm the package exists, is the intended one, and fits the project's constraints. Prefer the standard library and what the project already uses.
- When documentation and code disagree, the code that runs wins; mention the discrepancy.
- Write down the two or three facts about the system that your change depends on, with where you verified each (file and line, or the probe you ran). Put the non-obvious ones in your report.
