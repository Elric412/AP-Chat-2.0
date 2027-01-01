# Vue 3 / Svelte 5 / Solid — Component Typing

The skill defaults to React patterns in `references/react-typing-cookbook.md`. Most TS rules apply equally to other frameworks; this file covers the framework-specific component typing.

---

## Vue 3 (Composition API + `<script setup lang="ts">`)

### Props with `defineProps`

```vue
<script setup lang="ts">
import { z } from 'zod';

interface Props {
  user: User;
  size?: 'sm' | 'md' | 'lg';
  onSelect?: (id: UserId) => void;
}

const props = withDefaults(defineProps<Props>(), {
  size: 'md',
});
</script>
```

`defineProps<Props>()` is the canonical TS-friendly form. `withDefaults` lets you provide defaults without losing type safety.

### Events with `defineEmits`

```vue
<script setup lang="ts">
const emit = defineEmits<{
  select: [id: UserId];
  delete: [];
  update: [user: User, reason: string];
}>();

function handleClick() {
  emit('select', props.user.id);
}
</script>
```

The tuple form gives precise event signatures. Forget the type and the call-site loses safety.

### Composables with explicit return types

```ts
// composables/useUser.ts
import { ref, computed, type Ref } from 'vue';

interface UseUserReturn {
  user: Ref<User | null>;
  isLoaded: Ref<boolean>;
  load: (id: UserId) => Promise<void>;
}

export function useUser(): UseUserReturn {
  const user = ref<User | null>(null);
  const isLoaded = computed(() => user.value !== null);
  async function load(id: UserId) { user.value = await fetchUser(id); }
  return { user, isLoaded, load };
}
```

Same `ts-explicit-return-types-public.md` rule applies — composables are public exports.

### Pinia stores

```ts
import { defineStore } from 'pinia';

interface State {
  users: User[];
  isLoading: boolean;
}

export const useUserStore = defineStore('users', {
  state: (): State => ({ users: [], isLoading: false }),
  getters: {
    byId: (state) => (id: UserId) => state.users.find(u => u.id === id),
  },
  actions: {
    async load() {
      this.isLoading = true;
      this.users = await fetchUsers();
      this.isLoading = false;
    },
  },
});
```

The `state` factory's return type drives everything else. Annotate it explicitly.

### Form validation: VeeValidate + Zod

```vue
<script setup lang="ts">
import { useForm } from 'vee-validate';
import { toTypedSchema } from '@vee-validate/zod';
import { z } from 'zod';

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

const { handleSubmit, errors, defineField } = useForm({
  validationSchema: toTypedSchema(LoginSchema),
});

const [email, emailAttrs] = defineField('email');
const [password, passwordAttrs] = defineField('password');

const onSubmit = handleSubmit((values) => {
  // values is typed as z.infer<typeof LoginSchema>
});
</script>
```

Same `fe-zod-rhf-forms.md` pattern, different binding library.

---

## Svelte 5 (runes era)

### Props with the `$props` rune

```svelte
<script lang="ts">
  interface Props {
    user: User;
    size?: 'sm' | 'md' | 'lg';
    onSelect?: (id: UserId) => void;
  }

  let { user, size = 'md', onSelect }: Props = $props();
</script>
```

The destructure form gives you defaults and types in one line.

### State with `$state`

```svelte
<script lang="ts">
  let count = $state(0);                          // typed as number
  let user = $state<User | null>(null);           // explicit when initial is narrow
  let items = $state<Item[]>([]);
</script>
```

`$state` infers from the initial value; supply an explicit generic when the initial type is too narrow.

### Derived state with `$derived`

```svelte
<script lang="ts">
  let items = $state<Item[]>([]);
  const sortedItems = $derived(items.toSorted((a, b) => a.priority - b.priority));
</script>
```

This *is* the `fe-derived-state-no-effect.md` pattern. Svelte 5 makes it idiomatic.

### Effects with `$effect`

```svelte
<script lang="ts">
  let userId: UserId = $props().userId;
  let user = $state<User | null>(null);

  $effect(() => {
    let cancelled = false;
    fetchUser(userId).then(u => { if (!cancelled) user = u; });
    return () => { cancelled = true; };          // cleanup
  });
</script>
```

The cleanup return is your cancellation hook. Treat it like React's effect-cleanup.

### Stores typed

```ts
// stores/counter.ts
import { writable, type Writable } from 'svelte/store';

interface CounterStore extends Writable<number> {
  increment: () => void;
}

function createCounter(): CounterStore {
  const { subscribe, set, update } = writable(0);
  return { subscribe, set, update, increment: () => update(n => n + 1) };
}

export const counter = createCounter();
```

In Svelte 5, the runes are usually preferred over stores; legacy stores still work.

---

## Solid

### Props are objects, not destructured

```tsx
import type { Component } from 'solid-js';

interface Props {
  user: User;
  onSelect?: (id: UserId) => void;
}

export const UserCard: Component<Props> = (props) => {
  return <div onClick={() => props.onSelect?.(props.user.id)}>{props.user.name}</div>;
};
```

Don't destructure `props` — it breaks Solid's reactivity. Access via `props.x` everywhere.

### Signals

```ts
import { createSignal, createMemo } from 'solid-js';

const [count, setCount] = createSignal(0);
const doubled = createMemo(() => count() * 2);

setCount(c => c + 1);             // typed: count() is number
```

Signals are functions. Reading is `count()`; writing is `setCount(value)` or `setCount(prev => next)`.

### Stores

```ts
import { createStore, type SetStoreFunction } from 'solid-js/store';

interface State {
  user: User | null;
  items: Item[];
}

const [state, setState] = createStore<State>({ user: null, items: [] });
setState('items', items => [...items, newItem]);
```

The store function gives you fine-grained reactivity into nested fields.

---

## Patterns that are universal

- **Discriminated unions for state** — same `ts-discriminated-unions.md` rule, every framework.
- **Validate at boundaries with Zod** — same `val-validate-at-boundaries.md`, every framework.
- **Branded IDs** — same `ts-branded-types.md`, every framework.
- **Result types for fallible operations** — same `val-result-types.md`, every framework.
- **Suspense / error boundaries** — Vue's `<Suspense>` and `<ErrorBoundary>` (or library equivalents); Svelte 5's `<svelte:boundary>`; Solid's `<ErrorBoundary>` and `<Suspense>`. Same idea, different syntax.

The skill's TypeScript discipline is framework-agnostic. Frameworks differ in idioms; the typing rules don't.
