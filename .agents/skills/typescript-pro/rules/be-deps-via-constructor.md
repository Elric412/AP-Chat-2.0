---
title: Inject dependencies via constructor, not service locators
impact: HIGH
impactDescription: Service locators hide dependencies behind runtime keys, defeating type checking, testability, and refactor tools.
domain: backend
tags: architecture, dependency-injection, di, testing
---

## Inject dependencies via constructor, not service locators

A service locator (`container.get<T>('UserService')`) trades type safety for superficial convenience: you can ask for "anything", but the compiler can't verify the key matches the type, the dependency graph is invisible, and tests have to bootstrap the container instead of just passing fakes.

Constructor injection is the opposite: dependencies are explicit, type-checked, and easy to fake.

**Incorrect (the locator hides what's required):**

```typescript
class OrderService {
  async create(dto: CreateOrderDto) {
    const repo = container.get<UserRepository>('UserRepository');
    const billing = container.get<BillingClient>('BillingClient');
    // Was anything else required? Reading this method tells you nothing.
  }
}
```

Tests now require booting the container with mocks for every key — most of which the test doesn't care about.

**Correct (dependencies are visible at the type signature):**

```typescript
export class OrderService {
  constructor(
    private readonly users: UserRepository,
    private readonly billing: BillingClient,
    private readonly clock: Clock = systemClock,
  ) {}

  async create(dto: CreateOrderDto): Promise<Result<Order, CreateOrderError>> {
    // ...
  }
}

// in tests
const svc = new OrderService(fakeUserRepo, fakeBilling, fixedClock);
```

You can use any IoC container you want at the *composition root* (NestJS, tsyringe, awilix, etc.) — but the *services themselves* should be locator-free. The container's job is to wire the graph once at startup; everywhere else, dependencies are constructor params.

**A few discipline points:**

- **No `any` for dependencies.** Each gets an interface or a class type.
- **Make collaborators interfaces, not concrete classes,** when there's any chance of multiple implementations or of faking in tests.
- **Inject side effects:** `Clock`, `Logger`, `IdGenerator`, `Random` — anything that touches the outside world. Then tests are deterministic without monkey-patching.
- **Avoid optional deps with defaults to a singleton** — that's a service locator wearing a disguise. Either the dep is required, or it's a configuration value with a literal type.

The bigger picture: a senior engineer can scan a class header and know exactly what it needs to run. With a locator, that information is scattered across method bodies. The constructor is the documentation.
