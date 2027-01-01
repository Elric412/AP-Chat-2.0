---
title: Validate server-action inputs with Zod
impact: CRITICAL
impactDescription: Server actions are public endpoints. Skipping validation is the same vulnerability as an unvalidated REST handler.
domain: frontend
tags: nextjs, server-actions, zod, validation, security
---

## Validate server-action inputs with Zod

A server action is callable by anyone who can craft an HTTP request to your origin. Treat its inputs the same way you'd treat a REST endpoint: parse with a Zod schema before doing anything else, and return a structured result the client can render.

**Incorrect (the `FormData` sleight-of-hand):**

```tsx
'use server';
export async function createPost(formData: FormData) {
  const title   = formData.get('title')   as string;     // ❌ pretending
  const content = formData.get('content') as string;     // ❌ may be null
  await db.posts.create({ title, content, authorId: 'whoever' }); // 💥
}
```

**Correct (schema → parse → typed work):**

```tsx
'use server';
import { z } from 'zod';

const CreatePostInput = z.object({
  title:   z.string().min(1).max(200),
  content: z.string().min(1).max(50_000),
});

type CreatePostState =
  | { status: 'idle' }
  | { status: 'success'; postId: PostId }
  | { status: 'error'; fieldErrors: Record<string, string[]> }
  | { status: 'error'; message: string };

export async function createPost(
  _prev: CreatePostState,
  formData: FormData,
): Promise<CreatePostState> {
  const session = await auth(); // explicit; never trust an ambient user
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

Then on the client, `useFormState`/`useActionState` consumes the discriminated `CreatePostState` and renders each branch — exhaustively, with `assertNever` (see `ts-never-exhaustiveness.md`).

**Even better: `next-safe-action`.** It bundles validation, auth middleware, and a clean client hook into a single package, with the same Zod-first ethos. For non-trivial apps, scaffold it by default — see `references/nextjs-server-actions-typing.md`.

**Three reinforcing rules:**

1. **Re-authenticate inside the action.** Don't trust a hidden form field, a cookie alone, or "the user must be logged in to see the form." Server actions can be invoked by anything.
2. **Don't expose internal IDs in the action signature.** Resolve them server-side from the session.
3. **Return a value, don't throw.** The client needs to render success / validation errors / fatal errors as distinct UI states. A thrown error in a server action becomes an opaque "Something went wrong."
