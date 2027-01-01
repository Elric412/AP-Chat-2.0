# Next.js Server Actions — Typing Recipes

Server actions look like normal async functions, but they're public HTTP endpoints. Treat their inputs as untrusted, return discriminated state, and re-authenticate inside the action.

---

## 1. The minimum-viable typed server action

```tsx
'use server';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { db }   from '@/lib/db';

const CreatePostInput = z.object({
  title:   z.string().min(1).max(200),
  content: z.string().min(1).max(50_000),
});

export type CreatePostState =
  | { status: 'idle' }
  | { status: 'success'; postId: string }
  | { status: 'error'; fieldErrors: Record<string, string[]> }
  | { status: 'error'; message: string };

export async function createPost(
  _prev: CreatePostState,
  formData: FormData,
): Promise<CreatePostState> {
  const session = await auth();
  if (!session) return { status: 'error', message: 'Sign in to post' };

  const parsed = CreatePostInput.safeParse({
    title:   formData.get('title'),
    content: formData.get('content'),
  });
  if (!parsed.success) {
    return { status: 'error', fieldErrors: parsed.error.flatten().fieldErrors };
  }

  const post = await db.posts.create({ ...parsed.data, authorId: session.userId });
  return { status: 'success', postId: post.id };
}
```

Three things make this senior-grade:
1. **Re-auth inside the action.** Forms can be replayed; cookies can be present without intent.
2. **Zod-validated FormData.** Don't `as string` the values.
3. **Discriminated return type.** The client can render every state exhaustively.

---

## 2. The client form (with `useActionState`)

```tsx
'use client';
import { useActionState } from 'react';
import { createPost, type CreatePostState } from './actions';
import { useFormStatus } from 'react-dom';

const initial: CreatePostState = { status: 'idle' };

function SubmitButton() {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save'}</button>;
}

export function NewPostForm() {
  const [state, action] = useActionState(createPost, initial);

  return (
    <form action={action}>
      <input name="title" />
      <textarea name="content" />
      <SubmitButton />

      {state.status === 'error' && 'fieldErrors' in state && (
        <ul>{Object.entries(state.fieldErrors).map(([k, v]) =>
          <li key={k}><strong>{k}:</strong> {v?.join(', ')}</li>)}
        </ul>
      )}
      {state.status === 'error' && 'message' in state && <p>{state.message}</p>}
      {state.status === 'success' && <p>Saved! id: {state.postId}</p>}
    </form>
  );
}
```

The discriminated `state` lets the JSX render every case without flag soup.

---

## 3. With `next-safe-action` (recommended for non-trivial apps)

`next-safe-action` collapses validation, auth middleware, and a typed client hook into a clean primitive. It's the de-facto pattern for production Next.js apps.

```ts
// lib/safe-action.ts
import { createSafeActionClient } from 'next-safe-action';
import { auth } from '@/lib/auth';
import { Forbidden } from '@/lib/errors';

export const action = createSafeActionClient({
  handleServerError(e) {
    if (e instanceof Error) return e.message;
    return 'Internal error';
  },
});

export const authedAction = action.use(async ({ next }) => {
  const session = await auth();
  if (!session) throw Forbidden('Not signed in');
  return next({ ctx: { userId: session.userId } });
});
```

```ts
// app/posts/actions.ts
'use server';
import { z } from 'zod';
import { authedAction } from '@/lib/safe-action';
import { db } from '@/lib/db';

const CreatePostInput = z.object({
  title:   z.string().min(1).max(200),
  content: z.string().min(1).max(50_000),
});

export const createPost = authedAction
  .inputSchema(CreatePostInput)
  .action(async ({ parsedInput, ctx }) => {
    const post = await db.posts.create({ ...parsedInput, authorId: ctx.userId });
    return { postId: post.id };
  });
```

```tsx
// client component
'use client';
import { useAction } from 'next-safe-action/hooks';
import { createPost } from './actions';

export function NewPostForm() {
  const { execute, result, status } = useAction(createPost);
  // status: 'idle' | 'executing' | 'hasSucceeded' | 'hasErrored'
  // result.data, result.validationErrors, result.serverError
}
```

The validation, the auth, and the typing are all centralized — and every action that uses `authedAction` is automatically gated.

---

## 4. Typed `searchParams` in App Router

`searchParams` is `Record<string, string | string[] | undefined>`. Validate with Zod:

```tsx
const SearchSchema = z.object({
  q:    z.string().default(''),
  page: z.coerce.number().int().positive().default(1),
  tag:  z.string().optional(),
});

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>; // Next 15+
}) {
  const raw = await searchParams;
  const parsed = SearchSchema.parse(raw);
  // parsed.page is a guaranteed positive integer
}
```

In Next 14 and earlier, `searchParams` was sync; in 15 it's async. Match your version.

---

## 5. Server actions returning files / streaming

For server actions that need to return non-JSON (CSV downloads, PDFs), use a route handler instead. Server actions are best when their *value* is a serializable result the client renders. For binaries, stream from a route handler.

---

## 6. Common pitfalls

- **Trusting hidden form fields** — never. The client can edit any field. Resolve trust-sensitive IDs from the session.
- **Throwing inside the action** — without an error boundary, the client receives an opaque "An error occurred." Catch known failures and return discriminated state; let truly unknown errors throw so the boundary catches them.
- **Sharing the schema only one way** — define the Zod schema in a shared module so both the form (via `zodResolver`) and the action (via `safeParse`) consume the same source.
- **Missing CSRF / origin checks** — Next handles this for actions invoked from same-origin forms, but custom JSON endpoints (route handlers) need explicit checks.
- **Mutating state without `revalidatePath` / `revalidateTag`** — the user sees stale data. After a successful mutation, invalidate the cache:

  ```ts
  import { revalidateTag } from 'next/cache';
  revalidateTag(`user:${ctx.userId}:posts`);
  ```
