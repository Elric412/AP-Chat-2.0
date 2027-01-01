# Review: few findings, each one real

Review noise has a cost: automated reviewers became useful only after cutting everything non-actionable. Report fewer, verified findings, ranked by what breaks.

## Procedure

1. **Understand the intent** from the description, the ticket and the tests before reading the code. Write the change's goal in one sentence; you'll judge the diff against it.
2. **Read the whole diff once for shape**: what moved, what's new, what's deleted, what's public. Then read the surrounding code of each hunk, not only the changed lines - most real bugs are in the interaction with unchanged code (callers, invariants, other readers of the same data).
3. **Hunt by category, in this order**: correctness (logic, boundaries, error paths, concurrency, data integrity, compatibility with existing callers and stored data), security (the weakness classes for this kind of change, see `security.md`), design (does it hide the right decision, does it add machinery the problem didn't need, does it fit the codebase), tests (would they fail if the change were wrong), then readability.
4. **For each candidate finding, build the failure scenario**: a concrete input, state or sequence and the wrong result it causes. Verify it - run it, write the failing test, or trace it line by line. If you can't construct a scenario, it's a question or a nit, not a bug.
5. **Rank** findings by severity: breaks correctness or security > breaks a contract or future change > maintainability > style. Drop nits a formatter or linter would catch.
6. **Write each finding** as: location, what's wrong, the failure scenario, a suggested fix. One finding per issue; no restating the code back.

## When you are the one being reviewed

Treat each review comment as a hypothesis: reproduce or trace it before changing code, fix the ones that hold, and reply with evidence for the ones that don't.
