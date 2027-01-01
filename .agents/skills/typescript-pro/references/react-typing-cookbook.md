# React + TypeScript Cookbook

Recipes for the spots where React typing is non-obvious. Each is a working pattern.

---

## 1. Component prop types (the four shapes)

```tsx
// 1. Simple
interface CardProps {
  title: string;
  onClose: () => void;
  children?: React.ReactNode;
}
function Card({ title, onClose, children }: CardProps) { /* ... */ }

// 2. Extending an HTML element
interface ButtonProps extends React.ComponentPropsWithoutRef<'button'> {
  variant?: 'primary' | 'ghost';
}
function Button({ variant = 'primary', ...rest }: ButtonProps) {
  return <button data-variant={variant} {...rest} />;
}

// 3. Discriminated for mutually exclusive modes (see fe-discriminated-union-props.md)
type ModalProps =
  | { mode: 'alert'; title: string; description: string }
  | { mode: 'confirm'; title: string; onConfirm: () => void; onCancel: () => void };

// 4. Generic
interface SelectProps<T> {
  options: ReadonlyArray<T>;
  value:   T | null;
  onChange:(v: T) => void;
  getKey:  (v: T) => string;
  getLabel:(v: T) => string;
}
function Select<T>(props: SelectProps<T>) { /* ... */ }
```

---

## 2. `forwardRef` with generics

The vanilla `React.forwardRef` erases the generic. Use this trick:

```tsx
import { forwardRef, type ForwardedRef } from 'react';

interface ListProps<T> {
  items: T[];
  render: (item: T) => React.ReactNode;
}

function ListInner<T>(
  { items, render }: ListProps<T>,
  ref: ForwardedRef<HTMLUListElement>,
) {
  return <ul ref={ref}>{items.map((it, i) => <li key={i}>{render(it)}</li>)}</ul>;
}

// Cast preserves the generic at the call site
export const List = forwardRef(ListInner) as <T>(
  props: ListProps<T> & { ref?: React.ForwardedRef<HTMLUListElement> },
) => ReturnType<typeof ListInner>;
```

In React 19+, refs are passed as a regular prop and this dance becomes unnecessary.

---

## 3. Polymorphic components with `as` prop

```tsx
import type { ElementType, ComponentPropsWithoutRef } from 'react';

type AsProp<T extends ElementType> = { as?: T };
type Polymorphic<T extends ElementType, OwnProps = {}> =
  React.PropsWithChildren<OwnProps & AsProp<T>> &
  Omit<ComponentPropsWithoutRef<T>, keyof OwnProps | 'as'>;

interface TextOwn { variant?: 'body' | 'h1' | 'h2'; }

export function Text<T extends ElementType = 'p'>(
  { as, variant = 'body', children, ...rest }: Polymorphic<T, TextOwn>,
) {
  const Tag = (as ?? 'p') as ElementType;
  return <Tag data-variant={variant} {...rest}>{children}</Tag>;
}

// All of these typecheck distinctly:
<Text>plain</Text>
<Text as="h1" variant="h1">title</Text>
<Text as="a" href="/x">link</Text>
```

---

## 4. Hook return types

Always annotate the return type of a custom hook.

```tsx
interface UseToggleReturn {
  on: boolean;
  toggle: () => void;
  set: (v: boolean) => void;
}

export function useToggle(initial = false): UseToggleReturn {
  const [on, setOn] = useState(initial);
  return {
    on,
    toggle: useCallback(() => setOn(v => !v), []),
    set:    useCallback((v: boolean) => setOn(v), []),
  };
}
```

For hooks that return discriminated state (loading/error/data), return a discriminated union — not three optional fields.

```tsx
type AsyncState<T, E> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'success'; data: T }
  | { status: 'error'; error: E };
```

---

## 5. `useReducer` with a typed action union

```tsx
type CounterState = { count: number; history: number[] };
type CounterAction =
  | { type: 'inc' }
  | { type: 'dec' }
  | { type: 'set'; value: number }
  | { type: 'reset' };

function counterReducer(state: CounterState, action: CounterAction): CounterState {
  switch (action.type) {
    case 'inc':   return { count: state.count + 1, history: [...state.history, state.count + 1] };
    case 'dec':   return { count: state.count - 1, history: [...state.history, state.count - 1] };
    case 'set':   return { count: action.value, history: [...state.history, action.value] };
    case 'reset': return { count: 0, history: [] };
    default:      return assertNever(action);
  }
}
```

Same `assertNever` exhaustiveness pattern from `ts-never-exhaustiveness.md`.

---

## 6. Typed Context

```tsx
type Theme = 'light' | 'dark';
interface ThemeContextValue {
  theme: Theme;
  setTheme: (t: Theme) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside <ThemeProvider>');
  return ctx;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<Theme>('light');
  const value = useMemo<ThemeContextValue>(() => ({ theme, setTheme }), [theme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
```

The `null` default + custom hook with assertion is the modern idiom — eliminates the "default value that's never used" awkwardness.

---

## 7. Event handlers

```tsx
const onChange: React.ChangeEventHandler<HTMLInputElement> = (e) => {
  const value = e.target.value;
};

const onSubmit: React.FormEventHandler<HTMLFormElement> = (e) => {
  e.preventDefault();
};

const onKeyDown: React.KeyboardEventHandler<HTMLDivElement> = (e) => {
  if (e.key === 'Enter') { /* ... */ }
};
```

Don't reach for `any`. The handler types are well-named and live in `React.*EventHandler`.

---

## 8. CSS-in-JS / styled-components / Emotion

```tsx
const Box = styled.div<{ $padded?: boolean }>`
  padding: ${p => p.$padded ? '16px' : '0'};
`;
```

Prefix transient props with `$` so they don't leak into the DOM. Type them as a generic on the `styled` factory.

---

## 9. Zustand — typed slices

```ts
import { create } from 'zustand';

interface CounterSlice {
  count: number;
  inc: () => void;
  reset: () => void;
}

export const useCounter = create<CounterSlice>((set) => ({
  count: 0,
  inc:   () => set(s => ({ count: s.count + 1 })),
  reset: () => set({ count: 0 }),
}));

// usage
const count = useCounter(s => s.count);   // selector keeps re-renders narrow
const inc   = useCounter(s => s.inc);
```

Compose multiple slices via intersection types and the spread pattern — see Zustand docs for "slice pattern."

---

## 10. The "controlled or uncontrolled" prop pattern

```tsx
type ControlledProps<T> =
  | { value: T;             onChange: (v: T) => void; defaultValue?: never }
  | { defaultValue?: T;     onChange?: (v: T) => void; value?: never };

function Input<T extends string | number>(props: ControlledProps<T>) {
  // narrow on `value in props` to switch behavior
}
```

Discriminated unions catch every "you can't pass both `value` and `defaultValue`" mistake at compile time.

---

## 11. Do not type `children` as `JSX.Element`

```tsx
// ❌ rejects strings, arrays, fragments, null
interface Bad   { children: JSX.Element; }

// ✅ accepts any valid React child
interface Good  { children?: React.ReactNode; }
```

`React.ReactNode` is the right shape 95% of the time. Reach for `React.ReactElement` only when you specifically need a single element to clone or inspect.
