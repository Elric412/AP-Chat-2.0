# Debugging: find the cause, prove it, fix it once

Capable agents usually find the right file; they fail by patching the symptom or a wrong theory. The weak link is the diagnosis, so spend effort there.

## Procedure

1. **Pin the symptom.** Write down the observed behaviour, the expected behaviour, and every concrete number or condition in the report ("about 1 in 50 requests", "only for accounts created before March", "since the last deploy"). Each detail is a clue the final explanation must account for.
2. **Reproduce.** Build the smallest test or script that fails for the reported reason, and read the actual failure, not just the exit code. If it won't reproduce, vary what the report hints at (data volume, timing, concurrency, configuration, environment, input shape) until it does. A bug you can't reproduce is a bug you can't claim to have fixed.
3. **Minimize.** Shrink the failing input or scenario (halve it, drop parts, delta-debug) until every remaining part matters. With a known good version, `git bisect run` the reproduction.
4. **Hypothesize, then predict.** State one falsifiable cause: "X happens because Y; if so, changing Z will flip the result". Run the experiment that distinguishes it from the alternatives: a print, a debugger breakpoint, an assertion, a smaller input. Keep a short log of hypotheses tried and what each experiment showed.
5. **Explain every symptom.** The root cause must explain all the facts from step 1, including why it is intermittent or scale-dependent. If one fact is unexplained, you may have found a second bug or the wrong one.
6. **Fix the cause, at the right layer.** The fix removes the mechanism, not the trigger you happened to reproduce. Ask what else feeds the same broken path (other callers, other data shapes, other configurations) and cover them. Symptom patches - a bigger limit, a retry, a sleep, a special case for the reported input, catching and ignoring the error - are not fixes.
7. **Regression test.** Turn the reproduction into a permanent test that failed before the fix and passes after (run it both ways). Parametrize over the dimension that mattered (sizes, boundaries, orderings).
8. **Look sideways.** Search for the same pattern elsewhere in the codebase; report or fix the siblings.

## Discipline

- Distrust comments, commit messages, variable names, and the reporter's theory until the code or a run confirms them.
- Read the code that actually runs (the installed version, the generated file, the deployed config), not the one you expect.
- After two experiments that disprove your theory, write down what you now know for sure and start from that, not from the old theory.
- If the evidence shows the behaviour is already correct, or the report is a misunderstanding, say so with the evidence; an unneeded change is a defect too. If it is partly fixed, fix only the remaining part.

## Usual homes of intermittent and scale-dependent bugs

- Ordering assumptions: sort stability, iteration order, "first match wins".
- Boundaries: off-by-one at the edges of ranges, buffers and windows; inclusive vs exclusive.
- Time: time zones, DST, clock skew, precision and rounding of timestamps.
- Concurrency: check-then-act, lost updates, unawaited tasks, shared mutable state, retries that duplicate effects.
- Data shape: nulls, duplicates, unicode, sizes and values that only appear in production.
- Resources: unbounded growth, leaked handles, limits and timeouts that only trigger under load.
- Error handling: a swallowed exception, or a fallback path that never ran before.
- Environment: configuration, versions, and feature flags that differ between where it works and where it fails.
