---
title: Use typed idempotency keys for replayable endpoints
impact: MEDIUM-HIGH
impactDescription: Webhooks retry. Payment APIs retry. Without idempotency keys, the second delivery double-charges the customer or double-ships the order.
domain: backend
tags: idempotency, webhooks, payments, reliability
---

## Use typed idempotency keys for replayable endpoints

Any endpoint that mutates state and can be retried by the caller (webhook receivers, payment processors, queue consumers) must dedupe by an idempotency key. Without it, a transient timeout becomes a duplicate charge — a bug your support team will hear about.

**Incorrect (retry causes duplicate side effects):**

```typescript
app.post('/webhooks/stripe', async (req, res) => {
  const event = req.body; // unverified
  if (event.type === 'charge.succeeded') {
    await fulfillOrder(event.data.object.metadata.orderId);
  }
  res.status(200).end();
});
```

If Stripe times out waiting for the 200 and retries, `fulfillOrder` runs twice.

**Correct (typed idempotency-key store + atomic check-and-set):**

```typescript
// src/idempotency.ts
import { z } from 'zod';
import type { Redis } from 'ioredis';

const IdempotencyEntrySchema = z.object({
  key:        z.string().min(1),
  status:     z.enum(['in_progress', 'completed', 'failed']),
  resultJson: z.string().optional(),  // serialized result for replay
  createdAt:  z.number().int(),
  expiresAt:  z.number().int(),
});
type IdempotencyEntry = z.infer<typeof IdempotencyEntrySchema>;

export class IdempotencyStore {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds = 60 * 60 * 24,
  ) {}

  async runOnce<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<{ replayed: boolean; value: T }> {
    const redisKey = `idem:${key}`;
    // Atomic check-and-set: SETNX returns 1 if we got the lock, 0 if it existed
    const acquired = await this.redis.set(
      redisKey,
      JSON.stringify({ key, status: 'in_progress', createdAt: Date.now(), expiresAt: Date.now() + this.ttlSeconds * 1000 }),
      'EX', this.ttlSeconds, 'NX',
    );

    if (acquired === null) {
      // Existing entry — wait briefly for in_progress to settle, then read result
      for (let i = 0; i < 30; i++) {
        const raw = await this.redis.get(redisKey);
        if (!raw) break;
        const parsed = IdempotencyEntrySchema.safeParse(JSON.parse(raw));
        if (!parsed.success) break;
        if (parsed.data.status === 'completed' && parsed.data.resultJson) {
          return { replayed: true, value: JSON.parse(parsed.data.resultJson) as T };
        }
        if (parsed.data.status === 'failed') {
          throw new Error(`Previous attempt for ${key} failed; not replayed`);
        }
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error(`Idempotency key ${key} in flight; client should retry later`);
    }

    try {
      const value = await fn();
      await this.redis.set(redisKey, JSON.stringify({
        key, status: 'completed',
        resultJson: JSON.stringify(value),
        createdAt: Date.now(), expiresAt: Date.now() + this.ttlSeconds * 1000,
      }), 'EX', this.ttlSeconds);
      return { replayed: false, value };
    } catch (err) {
      await this.redis.set(redisKey, JSON.stringify({
        key, status: 'failed',
        createdAt: Date.now(), expiresAt: Date.now() + this.ttlSeconds * 1000,
      }), 'EX', this.ttlSeconds);
      throw err;
    }
  }
}
```

**Use it in handlers:**

```typescript
app.post('/webhooks/stripe', async (req, res) => {
  // 1. Verify signature first (separate concern; never skip)
  const event = verifyStripeSignature(req.body, req.headers['stripe-signature']);

  // 2. Use Stripe's event.id as the idempotency key
  const { value, replayed } = await idempotency.runOnce(
    `stripe:${event.id}`,
    async () => {
      if (event.type === 'charge.succeeded') {
        await fulfillOrder(event.data.object.metadata.orderId);
      }
      return { processed: true };
    },
  );

  log.info('webhook processed', { eventId: event.id, replayed });
  res.status(200).json(value);
});
```

**Where to source the idempotency key:**

| Source | Use when... |
|--------|-------------|
| Provider's event ID (Stripe's `evt_...`, GitHub's `X-GitHub-Delivery`) | Webhook receivers |
| Client-supplied `Idempotency-Key` header | Public POST endpoints (Stripe-style API) |
| Hash of the message body | Queue consumers without a stable provider ID |
| Combined `(userId, action, timestamp-bucket)` | Anti-double-submit on form posts |

**Three reinforcing rules:**

1. **Verify the source first.** Idempotency without authenticity lets attackers replay or DoS your store.
2. **TTL the keys.** A day to a week is normal; longer wastes storage, shorter risks stale retries from sluggish providers.
3. **Cache the result, not just the lock.** The replay should return the same body the first attempt did, so the client experiences a clean retry.

**Where this rule does NOT apply:**

- Read-only endpoints — naturally idempotent; no key needed.
- Endpoints with PUT semantics on a known resource (state set once is fine to repeat).
- Truly internal RPC where the caller already dedupes upstream.

**Pair with `be-typed-middleware.md`** — wrap idempotency as middleware so handlers can't forget it.
