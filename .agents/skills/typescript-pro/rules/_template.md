---
title: <Rule Title — short, imperative>
impact: <CRITICAL | HIGH | MEDIUM-HIGH | MEDIUM | LOW-MEDIUM | LOW>
impactDescription: <one-sentence reason this rule matters>
domain: <backend | frontend | shared>
tags: <comma-separated tags>
---

## <Rule Title>

A 1–3 sentence explanation of *why* this rule matters. Don't restate the title.
Anchor the rule in a real failure mode, not abstract elegance.

**Incorrect (what tends to happen by default):**

```typescript
// bad code with the smell baked in
```

Why it bites: <one or two sentences explaining the actual failure that occurs.>

**Correct (the senior-engineer move):**

```typescript
// good code, with the rule applied
```

Why it works: <one or two sentences>.

**When the rule does NOT apply:**

- <edge case 1>
- <edge case 2>

Reference: <link or null>
