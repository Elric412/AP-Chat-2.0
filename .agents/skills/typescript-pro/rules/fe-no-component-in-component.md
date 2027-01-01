---
title: Don't define components inside other components
impact: MEDIUM-HIGH
impactDescription: An inner component is a new function on every parent render — React unmounts and remounts the entire subtree, dropping its state and re-running its effects.
domain: frontend
tags: react, performance, components, rerender
---

## Don't define components inside other components

A function declared inside a component body is a *new function reference* on every render. React identifies components by reference, so a different reference means "a different component" — which means unmount, remount, lose all state, re-run all effects.

**Incorrect (state lost every parent render):**

```tsx
function Parent() {
  const [count, setCount] = useState(0);

  // 💥 New Inner on every render of Parent
  function Inner() {
    const [innerCount, setInnerCount] = useState(0);
    return <button onClick={() => setInnerCount(c => c + 1)}>{innerCount}</button>;
  }

  return (
    <div>
      <Inner />
      <button onClick={() => setCount(c => c + 1)}>Parent: {count}</button>
    </div>
  );
}
```

Click the parent button: `count` increments, `innerCount` resets to `0`. The user expected `Inner` to keep its state.

**Correct (hoist `Inner` to module scope):**

```tsx
function Inner() {
  const [innerCount, setInnerCount] = useState(0);
  return <button onClick={() => setInnerCount(c => c + 1)}>{innerCount}</button>;
}

function Parent() {
  const [count, setCount] = useState(0);
  return (
    <div>
      <Inner />
      <button onClick={() => setCount(c => c + 1)}>Parent: {count}</button>
    </div>
  );
}
```

`Inner` is a stable reference; React reuses its instance across renders.

**The same trap with closures over parent state:**

```tsx
function Parent({ items }: { items: Item[] }) {
  // 💥 still defined inside Parent
  const Row = ({ item }: { item: Item }) => <li>{item.label}</li>;
  return <ul>{items.map(item => <Row key={item.id} item={item} />)}</ul>;
}
```

Hoist:

```tsx
function Row({ item }: { item: Item }) {
  return <li>{item.label}</li>;
}

function Parent({ items }: { items: Item[] }) {
  return <ul>{items.map(item => <Row key={item.id} item={item} />)}</ul>;
}
```

**"But I need to close over parent state":** pass it as a prop. That's what props are for.

```tsx
function Row({ item, onSelect }: { item: Item; onSelect: (id: string) => void }) {
  return <li onClick={() => onSelect(item.id)}>{item.label}</li>;
}

function Parent({ items }: { items: Item[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  return <ul>{items.map(item => <Row key={item.id} item={item} onSelect={setSelected} />)}</ul>;
}
```

**Genuine exceptions (rare):**

- **Wrapping an HOC at render time** — sometimes unavoidable; document why and stabilize with `useMemo` or `useCallback` where appropriate.
- **Dynamically generated component for a one-off page composition** — usually a smell; restructure to props.

**Reinforcing ESLint rule:**

```js
'react/no-unstable-nested-components': 'error',  // from eslint-plugin-react
```

When you see a violation, the fix is almost always "hoist it out".

**The detection heuristic:** if your component definition is indented more than once, it's probably wrong. Components live at module scope.
