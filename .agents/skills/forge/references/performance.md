# Performance: measure, find the real cost, remove it, prove nothing else changed

Intuition about where time goes is usually wrong, and most expert speedups sit in code an agent never looked at. Optimizations also break behaviour often; in one study about half of merged agent performance fixes either didn't deliver their claimed gain or changed behaviour on untested inputs.

## Procedure

1. **Set the target and the workload.** A number (p50/p99 latency, throughput, memory) on a representative input. If none is given, measure the current state and ask what "fast enough" is, or state the target you chose.
2. **Capture the old behaviour as an oracle** before touching anything: keep a frozen copy of the current implementation and a differential test that compares old and new outputs exactly (values, ordering, types, errors) on varied generated data, including boundary and degenerate cases.
3. **Measure before changing.** Run the benchmark several times; record median and spread. Then profile the real workload (cProfile/py-spy, pprof, perf, Instruments, the database's query log and `EXPLAIN`) and find where the time actually goes. Check wall time vs CPU time: high wall with low CPU means waiting (I/O, locks, network, queries), and no amount of CPU tuning helps.
4. **Estimate the ceiling.** Amdahl: speeding up a part that takes fraction p of the time can never beat 1/(1-p). Fix the largest term first.
5. **Remove cost structurally.** Prefer changing the shape of the work (fewer round trips, better algorithm, better access path, less data moved) over adding caches or special fast paths. A cache adds invalidation bugs and hides the cost instead of removing it; reach for it last, and only with a clear invalidation rule.
6. **Re-measure the same way**, then run the differential test and the full test suite. Report before/after numbers and the command that produced them.
7. **Stop at the target.** Further gains past the target need a reason; each one costs readability.

## Usual suspects

- **Hidden quadratics**: membership tests against a list inside a loop, repeated string or list concatenation, re-parsing or re-sorting inside a loop, nested scans for a join. They pass small tests and explode in production. Check scaling by timing at n, 2n, 4n (`scripts/measure.py scale`); a ratio near 4x per doubling is quadratic.
- **N+1 queries / round trips**: one query or RPC per item in a loop. Batch by construction: one set-based query (JOIN, GROUP BY, `IN (...)`), eager loading, or a batching loader. Count queries per request.
- **Missing or unused indexes**: a filter or join on an unindexed column scans the table; a function on the column or a wrong composite order defeats the index. Read the query plan and compare estimated vs actual rows.
- **Moving data you don't need**: `SELECT *`, fetching rows to aggregate in application code that the database could aggregate, serializing whole objects to use one field.
- **Allocation and layout** in hot loops: per-element objects, boxing, pointer chasing. Contiguous arrays and iterating in memory order can be worth 10x with the same algorithm.
- **Unbounded work**: no pagination, no limits, caches without eviction.

## Benchmarking without fooling yourself

- Warm up first; repeat; report the median and spread (or p50/p99), never a single run or a mean of noisy runs.
- Interleave A and B runs instead of running all of A then all of B (`scripts/measure.py compare`).
- Make sure the result is used, or the compiler/runtime may skip the work.
- Change one thing at a time. Run on a quiet machine; note that a few percent difference that flips between runs is noise.
- Benchmark at production-like size and shape. Optimizing for a toy input optimizes the wrong thing.

## Back-of-envelope numbers

Main memory reference ~100 ns; SSD random read ~100 us; same-datacenter round trip ~0.5 ms; a simple indexed DB query from application code ~0.1-1 ms including driver overhead. CPython does roughly 10-50 million simple operations per second; compiled code a few hundred million. Multiply round trips by latency before writing the code: 10,000 queries at 0.2 ms is 2 s no matter how fast each one is.

## Symptom -> likely cause -> first measurement

| Symptom | Likely cause | First measurement |
|---|---|---|
| Fine in tests, slow in production | Hidden quadratic, N+1, missing index | Time at n, 2n, 4n; query count |
| High latency, low CPU | Waiting on I/O, locks, network | Wall vs CPU time; query log |
| One slow query | Access path | `EXPLAIN` (ANALYZE) |
| p99 spikes, mean fine | GC, compaction, cron, fan-out tail | Correlate spike times with GC/job logs |
| More threads, same throughput | Serial section or lock contention | Scale test at 1/2/4/8 workers |
| Memory grows until OOM | Unbounded cache or leak | Heap snapshot at two points in time |
