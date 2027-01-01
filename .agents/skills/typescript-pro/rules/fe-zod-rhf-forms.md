---
title: Single Zod schema for form types and validation
impact: HIGH
impactDescription: Two truths (TS type + validation rules) drift; one Zod schema with `zodResolver` collapses them into a single source.
domain: frontend
tags: react, forms, zod, react-hook-form, validation
---

## Single Zod schema for form types and validation

A form has a *shape* (what fields exist), *rules* (what's valid), and *types* (what the values are after parsing). Express all three with one Zod schema. React Hook Form's `zodResolver` then connects validation to the form, and `z.infer` gives you the type for free.

**Incorrect (three drifting representations):**

```tsx
type LoginForm = { email: string; password: string };

const useLoginForm = () => useForm<LoginForm>({
  defaultValues: { email: '', password: '' },
  // validation in onSubmit, separately, easy to forget
});

function onSubmit(data: LoginForm) {
  if (!/.+@.+/.test(data.email)) return setError('email', 'invalid');
  if (data.password.length < 8)   return setError('password', 'short');
  // ...
}
```

**Correct (one schema → type + validator + form):**

```tsx
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';

const LoginSchema = z.object({
  email:    z.string().email(),
  password: z.string().min(8, 'At least 8 characters'),
});
type LoginForm = z.infer<typeof LoginSchema>;

export function LoginForm() {
  const { register, handleSubmit, formState: { errors, isSubmitting } } =
    useForm<LoginForm>({
      resolver: zodResolver(LoginSchema),
      defaultValues: { email: '', password: '' },
    });

  return (
    <form onSubmit={handleSubmit(async (data) => { await login(data); })}>
      <input {...register('email')} aria-invalid={!!errors.email} />
      {errors.email && <p>{errors.email.message}</p>}

      <input type="password" {...register('password')} />
      {errors.password && <p>{errors.password.message}</p>}

      <button type="submit" disabled={isSubmitting}>Sign in</button>
    </form>
  );
}
```

**Where it gets even better:**

- **Server action sharing the same schema.** Define the schema in a shared module; the server action imports it for `safeParse`, the form imports it for `zodResolver`. Now the client and server validation are *literally the same code*.

  ```ts
  // shared/login-schema.ts
  export const LoginSchema = z.object({ email: z.string().email(), password: z.string().min(8) });
  export type LoginForm = z.infer<typeof LoginSchema>;
  ```

- **Field-level async validation** (e.g. "username available?") via `.refine()` with an async predicate, surfaced through `zodResolver`'s async mode.

- **Transform on submit:** `z.string().transform(s => s.trim())` cleans input as it parses. `z.coerce.number()` turns text inputs into numbers without `+input.value`.

- **Discriminated form schemas** for multi-step forms: a single discriminated-union schema with a `step` literal makes each step's required fields explicit.

This rule is a high-leverage source of the "wow" effect: forms become noticeably less fragile, and the diff between `setState`-and-pray and senior-engineer code is exactly this.
