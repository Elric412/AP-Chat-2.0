# OpenAPI Typed Clients

When the API is described by an OpenAPI spec (yours or a third party's), generate the client. Hand-writing fetch calls is tedious *and* the resulting types drift from reality.

---

## The 2026 stack

| Tool | What it does |
|------|--------------|
| **`openapi-typescript`** | Compiles an OpenAPI 3.x spec into a single `.d.ts` of paths, components, and operations |
| **`openapi-fetch`** | Tiny (~5 KB) typed fetch wrapper that consumes the generated `.d.ts` |
| **`openapi-react-query`** (optional) | Type-safe TanStack Query hooks driven from the same spec |

Default to this stack for any external API with a published spec. It's smaller, simpler, and faster than the older codegen approaches (Swagger Codegen, NSwag, openapi-generator).

---

## Generate types from a spec

```bash
npx openapi-typescript https://api.example.com/openapi.json -o src/lib/api/types.ts
```

For local specs:

```bash
npx openapi-typescript ./spec.yaml -o src/lib/api/types.ts
```

Add this to a `package.json` script and run on CI to detect drift:

```json
{
  "scripts": {
    "api:types": "openapi-typescript https://api.example.com/openapi.json -o src/lib/api/types.ts",
    "api:check": "npm run api:types && git diff --exit-code src/lib/api/types.ts"
  }
}
```

---

## Use the typed client

```ts
import createClient from 'openapi-fetch';
import type { paths } from './types';

const client = createClient<paths>({ baseUrl: 'https://api.example.com' });

const { data, error, response } = await client.GET('/users/{id}', {
  params: { path: { id: '123' } },
});

if (error) {
  // error is typed per the spec's responses
  return handleApiError(error);
}
// data is typed per the spec's success response
console.log(data.email);
```

`data`, `error`, and the path/query parameters are all type-checked from the spec. Typos in the path or in parameter names fail to compile.

---

## With TanStack Query

```ts
import createFetchClient from 'openapi-fetch';
import { createClient } from 'openapi-react-query';
import type { paths } from './types';

const fetchClient = createFetchClient<paths>({ baseUrl: 'https://api.example.com' });
const $api = createClient(fetchClient);

// in a component
const { data, error, isLoading } = $api.useQuery('GET', '/users/{id}', {
  params: { path: { id: userId } },
});
```

Same type-safety as direct fetches, with TanStack Query's caching and invalidation.

---

## Even better: still parse with Zod at the boundary

The OpenAPI types are derived from the spec — but the spec might lie. The server might be returning slightly different shapes than documented. **Trust but verify:**

```ts
import { UserSchema } from './schemas';

const { data, error } = await client.GET('/users/{id}', { params: { path: { id } } });
if (error) return handleApiError(error);

// Belt and suspenders: parse the response with our own Zod schema
const user = UserSchema.parse(data);
```

This catches contract drift the moment it happens, not three calls deeper.

---

## Generating Zod schemas from OpenAPI

If you want Zod schemas matching the spec instead of (or in addition to) `.d.ts` types:

```bash
npx openapi-zod-client ./spec.yaml -o src/lib/api/schemas.ts
```

Now you have runtime validators that mirror the spec. Pair with `openapi-fetch` for type-safety, or replace it entirely if you prefer Zod-validated responses.

---

## If you OWN the API — generate the spec from your code

Don't hand-author OpenAPI YAML for an API you control. Generate it from your Zod schemas:

```ts
import { extendZodWithOpenApi, OpenApiGeneratorV3, OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

extendZodWithOpenApi(z);

const registry = new OpenAPIRegistry();
registry.register('User', UserSchema.openapi('User'));
registry.registerPath({ method: 'get', path: '/users/{id}', /* ... */ });

const generator = new OpenApiGeneratorV3(registry.definitions);
const spec = generator.generateDocument({ openapi: '3.0.0', info: { title: 'API', version: '1.0' } });
```

The spec, the validation, and the types all come from the same Zod schemas. One source of truth.

---

## Anti-patterns

- **Hand-writing fetch wrappers.** Generated clients survive API changes; hand-written ones drift.
- **Skipping Zod validation because "the types are typed."** Types are compile-time; the response is runtime.
- **Using `axios` for typed clients.** Axios's type system is weaker than `openapi-fetch`'s; the bundle is also bigger.
- **Generating the client into `src/` and committing it without a regen script.** Document the regeneration command in package.json so contributors don't desync.

---

## The wow default

For any greenfield app that integrates a third-party API with an OpenAPI spec: scaffold `openapi-typescript` + `openapi-fetch` + a `npm run api:types` script in the same gesture. It's a 10-line addition that prevents an entire class of "the API changed and we didn't notice" bugs.
