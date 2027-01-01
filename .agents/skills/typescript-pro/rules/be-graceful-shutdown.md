---
title: Implement graceful shutdown on SIGTERM
impact: MEDIUM-HIGH
impactDescription: A server that exits immediately on SIGTERM drops in-flight requests, corrupts queue messages, and leaves stale DB connections — every deploy is a small outage.
domain: backend
tags: ops, shutdown, sigterm, deployment
---

## Implement graceful shutdown on SIGTERM

When the orchestrator (Kubernetes, ECS, systemd) wants your service to stop, it sends `SIGTERM` first and gives you a deadline (typically 30 seconds) before sending `SIGKILL`. A server that doesn't trap `SIGTERM` exits at the first signal — dropping every in-flight request mid-response, leaving DB transactions un-committed, and abandoning queue messages mid-process.

**Incorrect (no signal handling — every deploy is a small outage):**

```typescript
const server = app.listen(env.PORT);
// nothing else; process exits the moment SIGTERM arrives
```

**Correct (typed shutdown sequence with deadline):**

```typescript
// src/shutdown.ts
import type { Server } from 'node:http';

interface ShutdownTask {
  readonly name:    string;
  readonly fn:      () => Promise<void>;
  readonly timeout: number;  // ms
}

const tasks: ShutdownTask[] = [];

export const onShutdown = (task: ShutdownTask): void => {
  tasks.push(task);
};

export const installShutdown = (server: Server, deadlineMs = 25_000): void => {
  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    log.info('shutdown initiated', { signal });

    // 1. Stop accepting new connections
    await new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
    }).catch((err) => log.error('server.close failed', { err }));

    // 2. Run shutdown tasks with per-task deadlines, in registration order
    const overall = setTimeout(() => {
      log.error('shutdown deadline exceeded — exiting hard');
      process.exit(1);
    }, deadlineMs);

    for (const task of tasks) {
      try {
        await Promise.race([
          task.fn(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`task '${task.name}' exceeded ${task.timeout}ms`)), task.timeout),
          ),
        ]);
        log.info('shutdown task complete', { task: task.name });
      } catch (err) {
        log.error('shutdown task failed', { task: task.name, err });
      }
    }

    clearTimeout(overall);
    log.info('shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT',  () => { void shutdown('SIGINT'); });
};
```

**Register tasks at the wiring root:**

```typescript
// src/main.ts
const server = app.listen(env.PORT);
installShutdown(server, 25_000);

onShutdown({ name: 'queue-consumer', fn: () => consumer.stop(),    timeout: 10_000 });
onShutdown({ name: 'db-pool',        fn: () => db.end(),           timeout: 5_000 });
onShutdown({ name: 'redis',          fn: () => redis.quit(),       timeout: 3_000 });
onShutdown({ name: 'metrics-flush',  fn: () => metrics.flush(),    timeout: 2_000 });
```

**The shutdown order matters:**

1. **Stop accepting new work** (HTTP server close, queue consumer pause).
2. **Drain in-flight work** (wait for current handlers to finish, `Promise.allSettled` over outstanding jobs).
3. **Flush observability** (logs, metrics, traces — *before* you close the connections that carry them).
4. **Close downstream connections** (DB, Redis, message brokers).
5. **Exit 0**.

If you reverse #3 and #4, your incident logs miss the shutdown trail.

**Health check coordination:**

While shutting down, the `/healthz` endpoint should return a non-200 (often 503) so the load balancer stops routing new traffic *before* you close listening sockets. Many orchestrators send SIGTERM and then continue routing for a few seconds; tell them to stop.

```typescript
let isReady = true;
app.get('/healthz', (_req, res) => res.status(isReady ? 200 : 503).end());

// in installShutdown, before server.close:
isReady = false;
await new Promise(r => setTimeout(r, 3000)); // give load balancers time to notice
```

**Where the rule does NOT apply:**

- One-shot scripts (CLIs, batch jobs) — they should still flush logs and close DB pools, but `installShutdown` may be overkill.
- Lambda / Cloud Run — the platform manages the lifecycle; use the platform-specific hooks (`process.on('beforeExit')` is unreliable on Lambda).
- Local dev — `SIGINT` handling is fine, but the deadline / overall complexity isn't necessary.

**Wow factor:** scaffold this on every greenfield server. It's three small files (`shutdown.ts`, register at boot, document in README) and it eliminates an entire class of "why did the deploy cause errors for 90 seconds" questions.
