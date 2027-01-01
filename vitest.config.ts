import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { importedSkillsPlugin } from "./src/constants/imported-skills-plugin";
import { designSystemAssetsPlugin } from "./src/design-systems/assets-plugin";
import { builtinPackagesPlugin } from "./src/builtins/assets-plugin";

// Two environments, not one.
//
// Most `*.test.ts` suites are pure logic, but every file used to pay for a full
// jsdom document: environment setup alone was 213 s of the 456 s run. The
// `unit` project runs in `node`; anything that renders or touches storage is
// `jsdom` — every `*.test.tsx`, plus the `*.test.ts` suites that opt in with a
// `// @vitest-environment jsdom` docblock at the top of the file.
export default defineConfig({
  plugins: [importedSkillsPlugin(), designSystemAssetsPlugin(), builtinPackagesPlugin(), react()],
  test: {
    globals: true,
    testTimeout: 30000,
    setupFiles: ["./src/test/setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          globals: true,
          setupFiles: ["./src/test/setup.ts"],
          include: ["src/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          environment: "jsdom",
          globals: true,
          setupFiles: ["./src/test/setup.ts"],
          include: ["src/**/*.test.tsx"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      // Core logic. The old include measured `src/lib` only — 6.5k of 204k LOC —
      // so the floor could not see the execution kernel, the adapters, the
      // session log, the plugin host or the tools registry.
      include: [
        "src/lib/**/*.ts",
        "src/engine/**/*.ts",
        "src/adapters/**/*.ts",
        "src/session/**/*.ts",
        "src/plugin/**/*.ts",
        "src/tools/registry.ts",
        "src/tools/presenters.ts",
        "src/tools/spill.ts",
        "src/memory/palimpsest/engine.ts",
        "src/memory/palimpsest/recall.ts",
        "src/memory/palimpsest/journal.ts",
        "src/execution/kernel.ts",
        "src/execution/store.ts",
      ],
      // A regression floor at the measured level (2026-11-28: 72.9% of the
      // core set above), not an aspiration. Raise it as tests are added; never
      // lower it to make a change pass.
      thresholds: {
        lines: 70,
        functions: 71,
        branches: 72,
        statements: 70,
      },
    },
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
});
