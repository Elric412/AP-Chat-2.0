---
title: Use discriminated unions for mutually exclusive props
impact: HIGH
impactDescription: Props typed as "any one of these *or* any other" allow nonsense combinations the component then has to defend against at runtime.
domain: frontend
tags: react, props, discriminated-union, components
---

## Use discriminated unions for mutually exclusive props

When a component has modes that are *mutually exclusive* — icon-only vs text-only, controlled vs uncontrolled, link vs button — express that exclusivity in the prop type. Optional props with a runtime "exactly one of" check is a second-class solution: the compiler should refuse the wrong call sites, not the runtime.

**Incorrect (every prop is optional, every combination compiles):**

```tsx
type ButtonProps = {
  label?: string;
  icon?:  ReactNode;
  // anyone can pass both, neither, or neither + nothing useful
};

<Button />                                    // compiles, useless
<Button label="Save" icon={<Save />} />       // both; which renders?
```

**Correct (the type forbids invalid combinations):**

```tsx
type ButtonProps =
  | { variant: 'text';      label: string;       icon?: never }
  | { variant: 'icon-only'; icon:  ReactNode;    label: string /* a11y */; iconOnly: true }
  | { variant: 'icon-text'; label: string;       icon:  ReactNode };

function Button(props: ButtonProps) {
  switch (props.variant) {
    case 'text':      return <button>{props.label}</button>;
    case 'icon-only': return <button aria-label={props.label}>{props.icon}</button>;
    case 'icon-text': return <button>{props.icon}{props.label}</button>;
    default:          return assertNever(props);
  }
}

<Button variant="text" label="Save" />                    // ok
<Button variant="icon-only" icon={<Save />} label="Save" />// ok (label is the aria-label)
<Button variant="text" />                                  // ❌ label required
<Button variant="text" label="Save" icon={<Save />} />     // ❌ icon not allowed in text variant
```

**Where this pattern is gold:**

- **Controlled vs uncontrolled inputs:** `{ value: T; onChange: (v: T) => void } | { defaultValue?: T; onChange?: ... }`.
- **Polymorphic `as` prop:** `{ as: 'a'; href: string } | { as: 'button'; onClick: () => void }`.
- **Async UI states as props:** `{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; data: T }`.
- **Auth-aware components:** `{ user: User } | { user: null; signInUrl: string }`.

**A note on `never`:** the `icon?: never` trick lets the compiler reject extra props in a variant where they make no sense. It's verbose to read, but it gives the call site clean error messages — worth the typing cost on widely-used components.

**Where to back off:**

- Components with three or more equally-likely modes that share most props — sometimes a flat optional shape with a runtime check is more readable, especially in internal-only code. Engineering taste decides.
