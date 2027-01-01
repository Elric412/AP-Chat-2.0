---
title: Derive during render; don't mirror props into state
impact: MEDIUM
impactDescription: Mirroring causes off-by-one renders, stale data, and effect cascades that a single derived expression would replace.
domain: frontend
tags: react, state, effects, derivation
---

## Derive during render; don't mirror props into state

A `useState` initialized from a prop, then synced via `useEffect`, is almost always a bug. The state lags the prop by one render, the effect chain causes extra renders, and the derived value is one source of truth pretending to be two.

If a value can be *computed* from props or other state, compute it during render. State is for things the component *owns* (input draft text, "is this dialog open"), not for things it *receives*.

**Incorrect (mirror + sync):**

```tsx
function FullName({ firstName, lastName }: Props) {
  const [fullName, setFullName] = useState(`${firstName} ${lastName}`);
  useEffect(() => {                // 💥 lags one render
    setFullName(`${firstName} ${lastName}`);
  }, [firstName, lastName]);
  return <span>{fullName}</span>;
}
```

**Correct (derive at render):**

```tsx
function FullName({ firstName, lastName }: Props) {
  const fullName = `${firstName} ${lastName}`;     // free
  return <span>{fullName}</span>;
}
```

For expensive derivations, `useMemo` *with primitive deps*:

```tsx
const sortedItems = useMemo(
  () => items.toSorted((a, b) => a.priority - b.priority),
  [items],
);
```

(Note `Array.prototype.toSorted` returns a new array — see `js-tosorted-immutable` from the Vercel React skill for the larger pattern.)

**The "reset on prop change" exception** — if you genuinely need internal state that resets when a prop changes:

```tsx
// React docs' canonical recipe
function ProfileEditor({ userId }: { userId: UserId }) {
  return <ProfileForm key={userId} userId={userId} />;
  //                  ^^^^^^^^^^^^ React unmounts/remounts when userId changes
}
```

`key` to reset > effect to sync, every time.

**A heuristic:**

- If the new state value is a pure function of props or other state → derive.
- If the new state value depends on user interaction or external events (network, timers, events) → state with `useEffect`.
- If both → restructure: lift the "external" part into props, derive the rest.

**Pair with:**

- `rerender-derived-state-no-effect` from the Vercel React skill (broader rule).
- `fe-error-boundary-typing.md` — derived UI states from server-state hooks naturally fall into discriminated unions.
