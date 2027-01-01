import type { WireValue } from './wire';

export interface ServerDefinition {
  id: string;
  displayName: string;
  extensions: readonly string[];
  languageIds: readonly string[];
  command: readonly string[];
  rootMarkers: readonly string[];
  excludeMarkers?: readonly string[];
  includeIfMarkers?: readonly string[];
  priority: number;
  coRun: boolean;
  supersedes?: readonly string[];
  requiresCommand?: string;
  projectLocalBinary?: string;
  initializationOptions?: Readonly<Record<string, WireValue>>;
  envDefaults?: Readonly<Record<string, string>>;
  startupTimeoutMs?: number;
  note?: string;
}

export const BUILT_IN_SERVERS: readonly ServerDefinition[] = [
  {
    id: 'typescript',
    displayName: 'TypeScript',
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    command: ['typescript-language-server', '--stdio'],
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    excludeMarkers: ['deno.json', 'deno.jsonc'],
    priority: 10,
    coRun: false,
    projectLocalBinary: 'node_modules/.bin/typescript-language-server',
  },
  {
    id: 'deno',
    displayName: 'Deno',
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    command: ['deno', 'lsp'],
    rootMarkers: ['deno.json', 'deno.jsonc'],
    includeIfMarkers: ['deno.json', 'deno.jsonc'],
    priority: 20,
    coRun: false,
    supersedes: ['typescript'],
  },
  {
    id: 'vue',
    displayName: 'Vue',
    extensions: ['.vue'],
    languageIds: ['vue'],
    command: ['vue-language-server', '--stdio'],
    rootMarkers: ['package.json', 'vue.config.js', 'vite.config.ts', 'vite.config.js'],
    priority: 15,
    coRun: true,
    supersedes: ['typescript'],
  },
  {
    id: 'svelte',
    displayName: 'Svelte',
    extensions: ['.svelte'],
    languageIds: ['svelte'],
    command: ['svelteserver', '--stdio'],
    rootMarkers: ['svelte.config.js', 'svelte.config.mjs', 'svelte.config.ts', 'package.json'],
    priority: 15,
    coRun: true,
  },
  {
    id: 'astro',
    displayName: 'Astro',
    extensions: ['.astro'],
    languageIds: ['astro'],
    command: ['astro-ls', '--stdio'],
    rootMarkers: ['astro.config.mjs', 'astro.config.ts', 'astro.config.js', 'package.json'],
    priority: 15,
    coRun: true,
  },
  {
    id: 'eslint',
    displayName: 'ESLint',
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.astro', '.svelte'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'vue', 'svelte', 'astro'],
    command: ['vscode-eslint-language-server', '--stdio'],
    rootMarkers: ['package.json', '.eslintrc', '.eslintrc.json', '.eslintrc.js', 'eslint.config.js', 'eslint.config.mjs'],
    priority: 5,
    coRun: true,
    projectLocalBinary: 'node_modules/.bin/vscode-eslint-language-server',
    note: 'Needs the eslint dependency in the project.',
  },
  {
    id: 'oxlint',
    displayName: 'Oxlint',
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.astro', '.svelte'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'vue', 'astro', 'svelte'],
    command: ['oxlint', '--lsp'],
    rootMarkers: ['package.json', '.oxlintrc.json'],
    priority: 4,
    coRun: true,
    projectLocalBinary: 'node_modules/.bin/oxlint',
  },
  {
    id: 'biome',
    displayName: 'Biome',
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'json'],
    command: ['biome', 'lsp-proxy'],
    rootMarkers: ['biome.json', 'biome.jsonc', 'package.json'],
    priority: 4,
    coRun: true,
    projectLocalBinary: 'node_modules/.bin/biome',
  },
  {
    id: 'pyright',
    displayName: 'Pyright',
    extensions: ['.py', '.pyi'],
    languageIds: ['python'],
    command: ['pyright-langserver', '--stdio'],
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.cfg', 'setup.py', 'requirements.txt', 'Pipfile'],
    priority: 10,
    coRun: false,
    projectLocalBinary: 'node_modules/.bin/pyright-langserver',
  },
  {
    id: 'ty',
    displayName: 'Ty',
    extensions: ['.py', '.pyi'],
    languageIds: ['python'],
    command: ['ty', 'server'],
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json'],
    priority: 9,
    coRun: false,
    note: 'Alternative to pyright; enable one.',
  },
  {
    id: 'gopls',
    displayName: 'Gopls',
    extensions: ['.go'],
    languageIds: ['go'],
    command: ['gopls'],
    rootMarkers: ['go.work', 'go.mod'],
    priority: 10,
    coRun: false,
    requiresCommand: 'go',
  },
  {
    id: 'rust',
    displayName: 'rust-analyzer',
    extensions: ['.rs'],
    languageIds: ['rust'],
    command: ['rust-analyzer'],
    rootMarkers: ['Cargo.toml', 'rust-toolchain.toml'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'clangd',
    displayName: 'clangd',
    extensions: ['.c', '.cpp', '.cc', '.cxx', '.c++', '.h', '.hpp', '.hh', '.hxx', '.h++'],
    languageIds: ['c', 'cpp'],
    command: ['clangd'],
    rootMarkers: ['compile_commands.json', '.clangd', 'CMakeLists.txt', 'Makefile'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'csharp',
    displayName: 'C#',
    extensions: ['.cs', '.csx'],
    languageIds: ['csharp'],
    command: ['csharp-ls'],
    rootMarkers: ['*.sln', '*.csproj', 'global.json'],
    priority: 10,
    coRun: false,
    note: 'Needs the .NET SDK.',
  },
  {
    id: 'razor',
    displayName: 'Razor',
    extensions: ['.razor', '.cshtml'],
    languageIds: ['razor'],
    command: ['csharp-ls'],
    rootMarkers: ['*.sln', '*.csproj', 'global.json'],
    priority: 11,
    coRun: true,
    note: 'Needs the .NET SDK and VS Code C# extension.',
  },
  {
    id: 'fsharp',
    displayName: 'F#',
    extensions: ['.fs', '.fsi', '.fsx', '.fsscript'],
    languageIds: ['fsharp'],
    command: ['fsautocomplete'],
    rootMarkers: ['*.sln', '*.fsproj', 'global.json'],
    priority: 10,
    coRun: false,
    note: 'Needs the .NET SDK.',
  },
  {
    id: 'jdtls',
    displayName: 'Java (jdtls)',
    extensions: ['.java'],
    languageIds: ['java'],
    command: ['jdtls'],
    rootMarkers: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle'],
    priority: 10,
    coRun: false,
    note: 'Needs Java 21 or newer.',
  },
  {
    id: 'kotlin-ls',
    displayName: 'Kotlin',
    extensions: ['.kt', '.kts'],
    languageIds: ['kotlin'],
    command: ['kotlin-lsp'],
    rootMarkers: ['build.gradle', 'build.gradle.kts', 'pom.xml', 'settings.gradle.kts'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'ruby-lsp',
    displayName: 'Ruby LSP',
    extensions: ['.rb', '.rake', '.gemspec', '.ru'],
    languageIds: ['ruby'],
    command: ['ruby-lsp'],
    rootMarkers: ['Gemfile', '*.gemspec'],
    priority: 10,
    coRun: false,
    requiresCommand: 'ruby',
  },
  {
    id: 'intelephense',
    displayName: 'PHP Intelephense',
    extensions: ['.php'],
    languageIds: ['php'],
    command: ['intelephense', '--stdio'],
    rootMarkers: ['composer.json'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'sourcekit-lsp',
    displayName: 'Swift',
    extensions: ['.swift', '.objc', '.objcpp'],
    languageIds: ['swift', 'objective-c', 'objective-cpp'],
    command: ['sourcekit-lsp'],
    rootMarkers: ['Package.swift', '*.xcodeproj'],
    priority: 10,
    coRun: false,
    requiresCommand: 'swift',
  },
  {
    id: 'dart',
    displayName: 'Dart',
    extensions: ['.dart'],
    languageIds: ['dart'],
    command: ['dart', 'language-server'],
    rootMarkers: ['pubspec.yaml'],
    priority: 10,
    coRun: false,
    requiresCommand: 'dart',
  },
  {
    id: 'bash',
    displayName: 'Bash',
    extensions: ['.sh', '.bash', '.zsh', '.ksh'],
    languageIds: ['shellscript'],
    command: ['bash-language-server', 'start'],
    rootMarkers: ['.git'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'lua-ls',
    displayName: 'Lua',
    extensions: ['.lua'],
    languageIds: ['lua'],
    command: ['lua-language-server'],
    rootMarkers: ['.luarc.json', '*.rockspec', 'stylua.toml'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'yaml-ls',
    displayName: 'YAML',
    extensions: ['.yaml', '.yml'],
    languageIds: ['yaml'],
    command: ['yaml-language-server', '--stdio'],
    rootMarkers: ['.github', 'docker-compose.yml', 'docker-compose.yaml'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'json-ls',
    displayName: 'JSON',
    extensions: ['.json', '.jsonc'],
    languageIds: ['json', 'jsonc'],
    command: ['vscode-json-language-server', '--stdio'],
    rootMarkers: ['package.json', 'tsconfig.json'],
    priority: 8,
    coRun: true,
  },
  {
    id: 'terraform',
    displayName: 'Terraform',
    extensions: ['.tf', '.tfvars'],
    languageIds: ['terraform'],
    command: ['terraform-ls', 'serve'],
    rootMarkers: ['*.tf', '.terraform.lock.hcl'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'prisma',
    displayName: 'Prisma',
    extensions: ['.prisma'],
    languageIds: ['prisma'],
    command: ['prisma', 'language-server', '--stdio'],
    rootMarkers: ['schema.prisma', 'prisma/schema.prisma'],
    priority: 10,
    coRun: false,
    requiresCommand: 'prisma',
  },
  {
    id: 'nixd',
    displayName: 'Nix',
    extensions: ['.nix'],
    languageIds: ['nix'],
    command: ['nixd'],
    rootMarkers: ['flake.nix', 'shell.nix', 'default.nix'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'ocaml-lsp',
    displayName: 'OCaml',
    extensions: ['.ml', '.mli'],
    languageIds: ['ocaml'],
    command: ['ocamllsp'],
    rootMarkers: ['dune-project', '*.opam'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'haskell-language-server',
    displayName: 'Haskell',
    extensions: ['.hs', '.lhs'],
    languageIds: ['haskell'],
    command: ['haskell-language-server-wrapper', '--lsp'],
    rootMarkers: ['*.cabal', 'stack.yaml', 'hie.yaml'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'elixir-ls',
    displayName: 'Elixir',
    extensions: ['.ex', '.exs'],
    languageIds: ['elixir'],
    command: ['elixir-ls'],
    rootMarkers: ['mix.exs'],
    priority: 10,
    coRun: false,
    requiresCommand: 'elixir',
  },
  {
    id: 'clojure-lsp',
    displayName: 'Clojure',
    extensions: ['.clj', '.cljs', '.cljc', '.edn'],
    languageIds: ['clojure'],
    command: ['clojure-lsp'],
    rootMarkers: ['deps.edn', 'project.clj', 'bb.edn'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'gleam',
    displayName: 'Gleam',
    extensions: ['.gleam'],
    languageIds: ['gleam'],
    command: ['gleam', 'lsp'],
    rootMarkers: ['gleam.toml'],
    priority: 10,
    coRun: false,
    requiresCommand: 'gleam',
  },
  {
    id: 'zig',
    displayName: 'Zig',
    extensions: ['.zig', '.zon'],
    languageIds: ['zig'],
    command: ['zls'],
    rootMarkers: ['build.zig', 'build.zig.zon'],
    priority: 10,
    coRun: false,
  },
  {
    id: 'julia-ls',
    displayName: 'Julia',
    extensions: ['.jl'],
    languageIds: ['julia'],
    command: ['julia'],
    rootMarkers: ['Project.toml', 'Manifest.toml'],
    priority: 10,
    coRun: false,
    requiresCommand: 'julia',
    note: 'Needs LanguageServer.jl installed.',
  },
  {
    id: 'tinymist',
    displayName: 'Typst',
    extensions: ['.typ', '.typc'],
    languageIds: ['typst'],
    command: ['tinymist'],
    rootMarkers: ['typst.toml', '*.typ'],
    priority: 10,
    coRun: false,
  },
];

export function normalizeExtensionName(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

export function extensionMatches(extensions: readonly string[], filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return extensions.some((candidate) => lower.endsWith(candidate.toLowerCase()));
}

export interface ScoredServer {
  definition: ServerDefinition;
  score: number;
}

export function matchServersForFile(definitions: readonly ServerDefinition[], filePath: string): ServerDefinition[] {
  const matched = definitions.filter((definition) => extensionMatches(definition.extensions, filePath));
  const superseded = new Set<string>();
  for (const definition of matched) {
    for (const target of definition.supersedes ?? []) superseded.add(target);
  }
  const kept = matched.filter((definition) => !superseded.has(definition.id));
  return kept.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
}

export function rankForQuery(definitions: readonly ServerDefinition[], filePath: string, method: string): ServerDefinition | null {
  const matched = matchServersForFile(definitions, filePath);
  if (matched.length === 0) return null;
  if (method === 'textDocument/diagnostic' || method === 'publishDiagnostics') {
    return matched[0] ?? null;
  }
  const primary = matched.find((definition) => !definition.coRun && definition.priority >= 10) ?? matched[0] ?? null;
  return primary;
}
