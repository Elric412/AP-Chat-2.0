# Algorithms: formalize, budget, oracle, then optimize

Models implement algorithms well and choose them badly: they fail on the observation that unlocks a problem, and their stated complexity is often wrong. So derive the structure on paper, and check both correctness and complexity by running code.

## Procedure

1. **Formalize.** Write the input, output and constraints precisely: sizes, value ranges, ordering guarantees (or their absence), duplicates, inclusive/exclusive bounds, what an empty or degenerate input must return. Restate the task as a known problem shape if one fits ("interval scheduling", "shortest path with non-negative weights", "minimize the maximum").
2. **Budget.** The largest input size sets the complexity you can afford (table below). For interpreted languages, divide the operation budget by 10-50. Count the hidden costs: slicing copies, `in` on a list, string concatenation in a loop, sorting inside a loop, building a set per query.
3. **Write the brute force first.** The obviously correct, slow version is your oracle. Keep it in the tests.
4. **Find the observation.** Work 3-4 small examples by hand. Ask what stays invariant, what is monotone (enables binary search or two pointers), what can be precomputed once and reused, what is decomposable (prefix sums, divide and conquer), what overlaps (dynamic programming), what is a graph in disguise.
5. **Generate two or three candidate approaches**, each with its complexity, before coding one. Greedy approaches need either an exchange-argument proof or a brute-force cross-check on thousands of small random cases; most wrong answers on hard problems are plausible greedy rules.
6. **Implement** with library primitives (sort, heap, bisect, hash map, deque) before hand-rolled structures. Name the invariant each loop maintains in a comment when it isn't obvious.
7. **Verify correctness**: differential test against the brute force on thousands of small random inputs, biased toward edge cases (empty, single, all equal, all distinct, extreme values, inverted or empty ranges).
8. **Verify complexity**: time it at n, 2n, 4n, 8n up to the real maximum (`scripts/measure.py scale`). The ratio per doubling tells you the exponent (~2x linear or n log n, ~4x quadratic). Run the worst-case shape, not only random input (sorted, all-equal, adversarial).
9. **Then tune constants** only if the measured time misses the target: avoid per-element objects and function calls in the hot loop, hoist invariants, use local variables, batch work.

## Input size -> affordable complexity (about 1 s of compiled code)

| n | Budget | Typical techniques |
|---|---|---|
| <= 10 | O(n!) | permutations, brute force |
| <= 20 | O(2^n * n) | subsets, bitmask DP |
| <= 40 | O(2^(n/2)) | meet in the middle |
| <= 500 | O(n^3) | interval DP, Floyd-Warshall |
| <= 5,000 | O(n^2) | pairwise DP, nested loops |
| <= 10^6 | O(n log n) or O(n) | sorting, heaps, binary search, two pointers, hashing, prefix sums |
| larger | O(log n) or O(1) | math, binary search on the answer, fast exponentiation |

## Shape -> candidate technique

| Shape | Candidates |
|---|---|
| Range sums, static | prefix sums |
| Range query with point updates | Fenwick tree, segment tree |
| Many range min/max queries, static | sparse table |
| Grouping, connectivity | union-find |
| Shortest paths | BFS (unweighted), Dijkstra (non-negative), Bellman-Ford (negative edges) |
| Ordering with dependencies | topological sort, then DP over the DAG |
| Monotone feasibility, "minimize the maximum" | binary search on the answer |
| Contiguous window constraints | two pointers, sliding window, monotonic deque |
| Top-k of a stream | size-k heap |
| Membership or join inside a loop | hash set/map, or sort + merge |
| Approximate counts at huge scale | HyperLogLog, Count-Min, Bloom filter (only if approximate is acceptable) |

## Numeric traps

- Floating-point sums depend on order; use exact types (integers, decimals, fractions) for money and counts, and compensated summation (`math.fsum`) for long float sums.
- Integer overflow in fixed-width languages: products of two 10^5-scale values exceed 32 bits; mid = lo + (hi - lo) / 2.
- Division and modulo of negative numbers differ between languages (floor vs truncation).
- Comparing floats with `==`; use a tolerance that matches the domain, or exact arithmetic.
