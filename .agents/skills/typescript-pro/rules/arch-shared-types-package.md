---
title: Share types between client and server via a workspace package
impact: MEDIUM-HIGH
impactDescription: Copy-pasted types drift; manually re-exported types create cross-package coupling that bundlers struggle to optimize.
domain: shared
tags: monorepo, types, workspace, frontend-backend
---

## Share types between client and server via a workspace package

In a project where the frontend and backend live together, the types they share — `User`, `OrderStatus`, request DTOs, error codes — should live in *one* place. The two ways teams get this wrong are:

1. Copy-pasting the types into both apps. They drift within a sprint.
2. Importing directly from the backend folder into the frontend. The backend's runtime modules sneak into the client bundle.

The correct shape is a **dedicated workspace package** with no runtime side effects, exporting types and Zod schemas only.

**Layout (pnpm / yarn workspaces / npm 9+):**

```
.
├── apps/
│   ├── web/            ← frontend
│   └── api/            ← backend
├── packages/
│   └── contracts/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── ids.ts          ← branded types
│           ├── user.ts         ← UserSchema + type
│           ├── order.ts        ← OrderSchema + type
│           ├── errors.ts       ← shared ErrorCode union
│           └── index.ts        ← package barrel (ok at package boundary)
└── pnpm-workspace.yaml
```

`packages/contracts/package.json`:

```json
{
  "name": "@app/contracts",
  "version": "0.0.0",
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "sideEffects": false,
  "exports": { ".": "./src/index.ts" }
}
```

Both apps depend on it:

```jsonc
// apps/api/package.json and apps/web/package.json
"dependencies": { "@app/contracts": "workspace:*" }
```

Then:

```ts
// apps/api/src/orders/handler.ts
import { CreateOrderSchema } from '@app/contracts/order';

// apps/web/src/orders/form.tsx
import { CreateOrderSchema, type CreateOrder } from '@app/contracts/order';
```

The schema is the single source of truth. The backend validates with it; the frontend builds its form against it; both read the same `type CreateOrder = z.infer<typeof CreateOrderSchema>`.

**Discipline that makes this work:**

- **`sideEffects: false`** in the package — every export is treeshakeable.
- **No runtime imports of server-only code** in the contracts package. Schemas are fine; `db`, `fs`, `child_process` are not.
- **Project references** in `tsconfig.json` so incremental builds are fast — see `references/monorepo-type-sharing.md`.
- **Versioning is just the workspace** — no need to publish to npm; `workspace:*` does the wiring.

**What about tRPC, oRPC, GraphQL Codegen?**

They are excellent solutions to the *same problem* and are absolutely worth using when their shape fits. This rule covers the simpler case where you don't want to introduce an RPC abstraction but still want one source of truth for shapes. The rule and tRPC are not in conflict — tRPC is, in spirit, this rule taken to its logical conclusion.
