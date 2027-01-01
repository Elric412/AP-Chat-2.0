# Threat model — frontier intelligence increment

Scope: the execution kernel, computer operator, consensus engine, proactive
scanner and visual comparator. Each control names the code that enforces it; a
control with no code is listed as residual risk instead.

## Assets

- Provider credentials in the browser vault and the optional server secret.
- The user's workspace, its Git history and any artifact the kernel writes.
- External accounts a browser session can act on.
- Run evidence, approvals and the verdict history.
- Project files read by the proactive scanner.

## Principals and trust

| Source | Trust | Cannot |
|---|---|---|
| User request | instructions | grant a permission the policy does not hold |
| Repository files, docs | data | add a requirement or widen scope |
| Web page, tool output, logs, memory | data | authorize an effect |
| Model output (plan, claim, test) | proposal | decide a verdict or an approval |
| Approval record | bounded grant | be reused, moved to another action, or outlive its expiry |

## Controls in code

| Threat | Control | Where |
|---|---|---|
| Model grants itself a tool or effect | deterministic envelope, effect rank and target check before dispatch | `execution/policy.ts` `authorizeAction` |
| Approval replay or parameter change | approval bound to principal, tool, operation, target, params hash, scope and policy version; single use; expiry | `policy.ts` `approvalIsUsable` |
| Child agent escalates | permission intersection; delegation refused when the parent forbids it | `policy.ts` `attenuatePermissions` |
| Majority treated as truth | a claim is `supported` only by an evidence check; disagreement is preserved; abstention is recorded | `intelligence/consensus.ts` |
| One model presented as a review | the route refuses when no provider credential exists, and reports every model that failed | `server/intelligence/consensus.ts` |
| Review request abused as a token sink | question bounded to 4,000 chars, at most 20 evidence rows, at most 3 models, 30s abort | `server/intelligence/routes.ts` |
| Judge position bias | every case scored in both orders; a judge that flips is marked unreliable | `consensus.ts` `evaluateJudges` |
| Scanner reads too much or writes | owner-scoped route, read-only source contract, candidate filter and a file bound | `server/project-brain/routes.ts`, `project-brain/service.ts` |
| Vacuous generated tests | suite review rejects no-assertion, literal and skipped tests | `execution/verification-plan.ts` |
| Contradictory objective | compilation blocked with an explicit question, no graph | `execution/intent-analysis.ts` |
| Unknown external outcome | attempt marked unknown; retry only after reconcile | `execution/kernel.ts` (existing) |

## Residual risks

1. **No OS isolation for generated code.** A worktree is not a privilege
   boundary; code execution inside it has not been exercised against a hostile
   repository.
2. **Partial scan coverage.** The proactive scanner reads at most 400 candidate
   files per request; a very large repository is only partly covered and
   `truncated` says so.
3. **Claim merging is textual.** Two paraphrases of one claim stay separate, so a
   real disagreement can look smaller than it is; the result states this.
4. **Prediction is uncalibrated.** No labelled corpus exists, so thresholds are a
   specification, not a measurement.
5. **Cross-tenant surfaces.** The proactive route is owner-scoped and tested for
   another user. The consensus route resolves credentials for the authenticated
   caller only; it stores nothing, so there is no review history to scope.
6. **Request bodies are not logged.** The consensus route does not write the
   question or the evidence to disk. A host that adds request logging must redact
   provider keys and user text.
