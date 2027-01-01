---
title: Organize by feature, not by layer
impact: MEDIUM-HIGH
impactDescription: A by-layer codebase scatters every feature across 8 folders; a by-feature codebase keeps everything for one feature in one place.
domain: shared
tags: architecture, organization, feature-folders, vertical-slice
---

## Organize by feature, not by layer

A common mistake is organizing by *technical role* — `controllers/`, `services/`, `models/`, `validators/`. Adding one feature touches eight folders; deleting one feature requires archaeology. Organize by **feature**: each feature owns its own controller, service, schemas, types, and tests in one folder.

**Incorrect (by-layer — every feature scattered):**

```
src/
├── controllers/
│   ├── userController.ts
│   ├── orderController.ts
│   └── invoiceController.ts
├── services/
│   ├── userService.ts
│   ├── orderService.ts
│   └── invoiceService.ts
├── schemas/
│   ├── userSchemas.ts
│   ├── orderSchemas.ts
│   └── invoiceSchemas.ts
├── repositories/
│   ├── userRepository.ts
│   ├── orderRepository.ts
│   └── invoiceRepository.ts
└── tests/
    ├── userTests.ts
    ├── orderTests.ts
    └── invoiceTests.ts
```

To add a `Refund` feature, you create five files in five folders. To delete it, you grep for "refund" across the whole codebase.

**Correct (by-feature — each feature self-contained):**

```
src/
├── features/
│   ├── users/
│   │   ├── routes.ts
│   │   ├── service.ts
│   │   ├── repository.ts
│   │   ├── schemas.ts
│   │   ├── types.ts
│   │   └── service.test.ts
│   ├── orders/
│   │   ├── routes.ts
│   │   ├── service.ts
│   │   ├── repository.ts
│   │   ├── schemas.ts
│   │   ├── types.ts
│   │   └── service.test.ts
│   └── invoices/ ...
├── shared/                ← only what's genuinely cross-feature
│   ├── ids.ts
│   ├── errors.ts
│   ├── result.ts
│   ├── env.ts
│   └── logger.ts
└── main.ts                ← composition root: wire features into the app
```

Adding `Refund` is one new folder. Deleting it is one `rm -rf`.

**The rules of feature folders:**

1. **One feature, one folder.** A feature is a domain concept (`users`, `orders`, `billing`), not a technical layer.
2. **Files inside a feature folder don't import from sibling features.** They import from `shared/` or accept dependencies via constructor (`be-deps-via-constructor.md`).
3. **`shared/` is for code with no feature ownership.** If `shared/` grows a folder per former feature, you've reinvented by-layer organization — refactor.
4. **The composition root (`main.ts` / `app.ts`) wires features together.** That's the *one* place that knows about all features.

**Frontend equivalent (Next.js / Remix):**

```
src/
├── app/                           ← Next.js App Router
│   ├── (marketing)/
│   ├── dashboard/
│   │   ├── page.tsx
│   │   └── loading.tsx
│   └── settings/
├── features/
│   ├── auth/
│   │   ├── components/
│   │   ├── hooks.ts
│   │   ├── schemas.ts
│   │   ├── server-actions.ts
│   │   └── types.ts
│   ├── billing/
│   └── ...
├── shared/
│   ├── ui/                        ← design system primitives (Button, Card)
│   ├── utils/
│   └── hooks/
└── lib/                           ← framework integration (db client, auth provider)
```

**Where the rule does NOT apply:**

- **Tiny apps** — under ~10 files, by-layer is fine. The reorg cost outweighs the benefit.
- **Strict DDD codebases** — domain/application/infrastructure layers (per `arch-domain-boundaries.md`) live *inside* each feature folder, not at the top level.
- **Monorepos** — feature *packages* across `packages/` are a higher-leverage version of this rule.

**Reinforcing tooling:**

- `eslint-plugin-import` with `import/no-restricted-paths` to prevent cross-feature imports:

```js
'import/no-restricted-paths': ['error', {
  zones: [
    { target: './src/features/*', from: './src/features/*' /* unless self */ },
  ],
}],
```

- ADRs (Architecture Decision Records) in `docs/adr/` for naming the features and explaining boundaries.

**Wow factor:** on a greenfield project, scaffold `src/features/`, `src/shared/`, and an empty `src/features/_template/` with a README explaining the convention. Future contributors fall into the pit of success.

**Pair with `arch-domain-boundaries.md`** (layering inside a feature) and `arch-acyclic-modules.md` (no cycles between features).
