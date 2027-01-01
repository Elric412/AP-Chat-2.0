# Monorepo Type Sharing

How to share types between frontend, backend, mobile, and shared libraries — without copy-paste, without leaking server modules into the client, and with fast incremental builds.

---

## 1. Layout (pnpm workspaces)

```
.
├── pnpm-workspace.yaml
├── package.json                  ← root, only devDependencies + scripts
├── turbo.json (or similar)
├── tsconfig.base.json            ← shared compiler options
├── apps/
│   ├── web/                      ← Next.js frontend
│   │   ├── package.json
│   │   └── tsconfig.json
│   └── api/                      ← Hono / Express backend
│       ├── package.json
│       └── tsconfig.json
└── packages/
    ├── contracts/                ← schemas + types (no runtime side effects)
    ├── ui/                       ← shared React components
    └── domain/                   ← shared domain logic (pure functions)
```

`pnpm-workspace.yaml`:

```yaml
packages:
  - 'apps/*'
  - 'packages/*'
```

`tsconfig.base.json`:

```jsonc
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  }
}
```

Every package extends this:

```jsonc
// packages/contracts/tsconfig.json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "./src",
    "outDir":  "./dist",
    "composite": true,
    "declaration": true,
    "declarationMap": true
  },
  "include": ["src/**/*"]
}
```

---

## 2. Shared `contracts` package — the heart

```
packages/contracts/
├── package.json
├── tsconfig.json
└── src/
    ├── ids.ts            ← branded UserId, OrderId, etc.
    ├── user.ts           ← UserSchema + User type
    ├── order.ts          ← OrderSchema + Order type
    ├── api/
    │   ├── createOrder.ts  ← CreateOrderRequest + Response schemas
    │   └── auth.ts
    ├── errors.ts         ← ErrorCode union, ApiError shape
    └── index.ts          ← package barrel (ok at package boundary)
```

`packages/contracts/package.json`:

```json
{
  "name": "@app/contracts",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "sideEffects": false,
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": {
    ".":          "./src/index.ts",
    "./ids":      "./src/ids.ts",
    "./user":     "./src/user.ts",
    "./order":    "./src/order.ts",
    "./api/*":    "./src/api/*.ts"
  },
  "dependencies": {
    "zod": "^3.23.0"
  }
}
```

The `exports` map gives consumers fine-grained imports — `import { UserSchema } from '@app/contracts/user'` instead of going through a barrel.

---

## 3. App `package.json` references

```jsonc
// apps/web/package.json
{
  "dependencies": {
    "@app/contracts": "workspace:*",
    "@app/ui":        "workspace:*"
  }
}
```

`workspace:*` tells pnpm to symlink the local source. No publishing needed.

---

## 4. TypeScript project references — fast incremental builds

In each app's `tsconfig.json`:

```jsonc
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    /* app-specific */
  },
  "references": [
    { "path": "../../packages/contracts" },
    { "path": "../../packages/ui" }
  ]
}
```

Then `tsc --build` understands the dependency graph and rebuilds only what changed. Pair with Turbo / Nx for cross-package caching.

---

## 5. Sharing via tRPC (the alternative)

If you control both ends and don't want to write request/response schemas separately, tRPC inverts the question: the *router type* is the contract.

```ts
// apps/api/src/router.ts
export const appRouter = router({
  user: router({
    byId: protectedProcedure
      .input(z.object({ id: UserIdSchema }))
      .output(UserSchema)
      .query(({ input, ctx }) => ctx.db.users.findById(input.id)),
  }),
});
export type AppRouter = typeof appRouter;
```

```ts
// apps/web/src/trpc.ts — the AppRouter type lives in @app/api
import { createTRPCReact } from '@trpc/react-query';
import type { AppRouter } from '@app/api/router';
export const trpc = createTRPCReact<AppRouter>();
```

The frontend imports a *type* from the backend (no runtime code) and gets full autocomplete + validation.

**When to use which:**

- **Plain shared `contracts` package** — when you want REST/serverless/multiple clients (mobile, third-parties), or when teams own the two ends separately.
- **tRPC** — when one team owns both ends and you'd rather not author request/response schemas at all.

The two are not mutually exclusive: a contracts package can hold the Zod schemas that tRPC routers reference.

---

## 6. Avoiding the "leaking server module" trap

A frontend importing from `@app/api/...` looks innocent until the bundler picks up a file with `pg`, `aws-sdk`, or `process.env.SECRET`. Two safeguards:

1. **Server-only imports** — add `import 'server-only';` to any module that must never bundle to the client. The bundler errors when a client component imports it.
2. **Limit `apps/api` exports** — its `package.json` `exports` map should only expose `./router` (a type-only file). All real implementations live behind that boundary.

```jsonc
// apps/api/package.json
"exports": {
  "./router": {
    "types":  "./src/router.ts",
    "import": null   // intentionally not importable as runtime
  }
}
```

(Or simpler: just don't have `apps/web` depend on `apps/api`. Have both depend on `@app/contracts` and let the network be the seam.)

---

## 7. Build orchestration with Turbo

`turbo.json`:

```json
{
  "tasks": {
    "build":   { "dependsOn": ["^build"], "outputs": ["dist/**", ".next/**"] },
    "lint":    { "dependsOn": ["^build"] },
    "typecheck": { "dependsOn": ["^build"] },
    "test":    { "dependsOn": ["^build"] }
  }
}
```

`^build` means "build every dependency first." Combined with project references, this scales to dozens of packages without re-typechecking the world on every change.

---

## 8. Common pitfalls

- **Forgetting `sideEffects: false`** in shared packages — kills tree-shaking on the consumers.
- **Not using `composite: true`** — incremental builds break, every change retypechecks the world.
- **Letting `paths` aliases drift** between `tsconfig.json` and bundler config — expressing the same alias twice always drifts. Use the workspace package name (`@app/contracts`), not a path alias, for cross-package imports.
- **Re-exporting runtime code through a contracts barrel** — keep it strictly schemas + types + branded id constructors. Anything with side effects belongs elsewhere.
