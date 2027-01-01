---
title: Use generic and polymorphic components for reuse
impact: MEDIUM-HIGH
impactDescription: A `Select<T>` that returns a typed `T` at the call site is the difference between reusable and re-buildable.
domain: frontend
tags: react, generics, polymorphic, components
---

## Use generic and polymorphic components for reuse

A `Select` that always emits `string` forces every consumer to stringify and re-parse domain values. A generic `Select<T>` keeps the type all the way through. Same for tables, lists, autocompletes, comboboxes — anything that operates over arbitrary item shapes.

**Generic component (item type flows to the call site):**

```tsx
interface SelectProps<T> {
  options:    ReadonlyArray<T>;
  value:      T | null;
  onChange:   (next: T) => void;
  getKey:     (item: T) => string;
  getLabel:   (item: T) => string;
  placeholder?: string;
}

export function Select<T>(props: SelectProps<T>) {
  return (
    <select
      value={props.value ? props.getKey(props.value) : ''}
      onChange={e => {
        const next = props.options.find(o => props.getKey(o) === e.target.value);
        if (next) props.onChange(next);
      }}
    >
      {props.placeholder && <option value="">{props.placeholder}</option>}
      {props.options.map(o => (
        <option key={props.getKey(o)} value={props.getKey(o)}>
          {props.getLabel(o)}
        </option>
      ))}
    </select>
  );
}

// call site — onChange receives a typed User, not a string id
<Select<User>
  options={users}
  value={selectedUser}
  onChange={setSelectedUser}
  getKey={u => u.id}
  getLabel={u => u.name}
/>
```

**Polymorphic component with `as` prop** (renders any element, keeps its native props):

```tsx
type AsProp<T extends ElementType> = { as?: T };
type PropsToOmit<T extends ElementType, P> = keyof (AsProp<T> & P);
type PolymorphicProps<T extends ElementType, OwnProps = {}> =
  PropsWithChildren<OwnProps & AsProp<T>> &
  Omit<ComponentPropsWithoutRef<T>, PropsToOmit<T, OwnProps>>;

type TextProps = { variant?: 'body' | 'h1' };

export function Text<T extends ElementType = 'p'>(
  { as, variant = 'body', children, ...rest }: PolymorphicProps<T, TextProps>,
) {
  const Tag = as ?? 'p';
  return <Tag data-variant={variant} {...rest}>{children}</Tag>;
}

<Text>plain</Text>                         // <p>
<Text as="h1" variant="h1">Hi</Text>       // <h1>, h1 props allowed
<Text as="a" href="/x">link</Text>         // <a>, anchor props allowed
```

**When NOT to bother:**

- One-shot UI that won't be reused elsewhere — generics add reading cost for no payoff.
- Components where every consumer happens to use `string` IDs — premature generic.

**Discipline:**

- Always name domain generics descriptively (`TItem`, not `T`) — see `style-naming-conventions.md`.
- Default the generic when sensible: `Select<T = string>` so simple uses don't need to specify it.
- Wrap the generic component with a `forwardRef` only if you actually need the ref. Generic + `forwardRef` requires the cast-to-correct-shape trick documented in `references/react-typing-cookbook.md`.
