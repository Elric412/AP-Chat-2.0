// Flat ESLint config aligned with the typescript-pro skill.
// Drop into project root as `eslint.config.mjs`.
//
// Install:
//   pnpm add -D eslint typescript-eslint @eslint/js
// (For React projects, also install:
//   pnpm add -D eslint-plugin-react-hooks eslint-plugin-react-refresh)

import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', '.next/**', 'node_modules/**', 'coverage/**', 'build/**'],
  },

  // Base + TypeScript with type-checked rules
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // === The "this skill cares" rules ===

      // Forbid `any`. Use `unknown` and narrow.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',

      // Forbid the `!` non-null assertion.
      '@typescript-eslint/no-non-null-assertion': 'error',

      // Forbid implicit `any` in catch — use `unknown`.
      '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',

      // Discourage type assertions on external data; encourage type guards.
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'as', objectLiteralTypeAssertions: 'never' },
      ],

      // Type-only imports for client bundle hygiene + correctness.
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-import-type-side-effects': 'error',

      // Floating promises silently swallow rejections — disallow.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',

      // Exhaustiveness in switch statements over discriminated unions.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',

      // Require explicit return types on public/exported functions.
      '@typescript-eslint/explicit-module-boundary-types': 'warn',

      // Discourage TypeScript `enum` — use `as const` objects instead.
      '@typescript-eslint/prefer-enum-initializers': 'error',
      'no-restricted-syntax': [
        'warn',
        {
          selector: 'TSEnumDeclaration[const=false]',
          message:
            'Prefer `as const` objects with derived types over `enum`. See rules/ts-const-objects-over-enums.md.',
        },
      ],

      // Cleaner equality, no implicit coercion.
      eqeqeq: ['error', 'always'],
      '@typescript-eslint/no-unnecessary-condition': 'warn',
      '@typescript-eslint/strict-boolean-expressions': [
        'warn',
        { allowString: false, allowNumber: false, allowNullableObject: false },
      ],

      // Unused vars: warn, but allow `_` prefix for intentional ignores.
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },

  // Optional: looser rules for tests
  {
    files: ['**/*.test.ts', '**/*.spec.ts', '**/*.test.tsx', '**/*.spec.tsx'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
    },
  },
);
