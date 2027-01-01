# Owned web engine: phases, research, and verification log

Owner-facing record for giving every tool-calling model working search, page
fetch and a scoped crawler without a paid search API. Each phase is meant to
ship alone and stay green.

Status legend: **done** (merged in the working tree, tests green), **next**
(designed, not written), **planned**.

---

## Baseline (measured before any change)

| Check | Result |
| --- | --- |
| `npm test` | 151 files, 1169 passed, 3 skipped, 0 failed |
| `npm run lint` | clean |
| `npm run typecheck` | **9 errors, exit 2** |

The 9 pre-existing type errors are not the two the brief predicted:

- `src/execution/browser-runtime.ts` (6): `attemptId` on `ArtifactRecord`,
  `revisionId` on `EvidenceRecord`, a hand-built `ApprovalRecord` missing
  `principal`/`operation`/`scope`/`policyVersion`/`createdAt`, and
  `"WAITING_APPROVAL"` not in `NodeStatus`.
- `src/test/apx-ui.test.ts` (1): `APP_SCOPE` is not exported by `src/apx/scopes`.
- `src/test/nextgen-search-and-news.test.ts` (2): `maxResults` on
  `FuseRankOptions`, `hasHistoryToolUse` on `ToolExposureInput`.

They are untouched, and no phase is allowed to add to the count.

---

## Re-check of the reported current state

Ten findings were sent; seven hold, three are stale or wrong. Evidence:

| Finding | Verdict | Evidence |
| --- | --- | --- |
| Supabase `web-search` first, DDG Instant + Wikipedia fallback | **Confirmed** | `src/engine/web-search-client.ts` |
| Server `web_search` uses Gemini grounding, same fallback | **Confirmed** | `src/server/tools/server-tool-executor.ts` |
| `src/web/fetcher.ts` is a direct browser fetch, no server route | **Confirmed (before Phase 1)** | now backed by `POST /api/web/fetch` |
| `checkUrlSafety` blocks literal IPs only, no DNS | **Confirmed (before Phase 1)** | `src/web/url-policy.ts` |
| Harness web tools gated on `supportsWebSearch`, 22/89 models | **Confirmed** | `resolveModePolicy` → `supportsSearchCapability` |
| Budget accumulates per conversation, 120 s from creation | **Wrong** | `WebEngine.beginTurn()` resets caps *and* the clock; `beginWebTurn()` is called from `local-chat-runner.ts` and `chat-executor.ts`. Test: `web-turn-budget.test.ts`. The *research executor* still owns its own caps, which is intended. |
| Exhausted budget returns `isError: false` | **Wrong** | `src/web/tools.ts` returns `isError: true` on budget exhaustion, search failure and `researchOutcomeStatus === 'failed'` |
| `web_research` with 0 sources is a success | **Wrong** | `researchOutcomeStatus()` maps 0 sources to `failed` → `isError: true` |
| Two tools named `web_search` under Anthropic native search | **Wrong** | the adapter skips its server tool when the request already carries a `web_search` function tool (`src/adapters/anthropic.ts`) |
| Gemini rejects `OBJECT` schemas without properties | **Confirmed** | enforced by the tool schema checks in the registry |

So Phase 0 was already implemented in this repo. It needed evidence, not a
rewrite; that evidence is now in `src/test/web-turn-budget.test.ts`,
`src/test/research-honesty.test.ts` and `src/test/interaction-modes.test.ts`
(policy table incl. tool-only models, native-grounding models, and models with
neither).

---

## Research notes

### Keyless sources

| Source | Rate limit / requirement | Terms note |
| --- | --- | --- |
| MediaWiki / Wikipedia Action API | 10 req/min unidentified, more with a descriptive `User-Agent`; ≤ 3 concurrent ([Wikimedia rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits), [API:Etiquette](https://www.mediawiki.org/wiki/API:Limits)) | Send `Bot/1.0 (url; contact)`; do not copy a browser UA |
| GitHub REST search | 10 req/min unauthenticated, 30 authenticated ([GitHub docs](https://docs.github.com/en/rest/search/search)) | Search is a separate rate pool from the 60 req/h core limit |
| StackExchange API | > 30 req/s per IP is dropped; 10 000/day per app key, shared per IP without a token ([Throttles](https://api.stackexchange.com/docs/throttle)) | Responses are gzip with `Content-Encoding` always set |
| arXiv API | 1 request / 3 s, single connection; `max_results` ≤ 30 000 in slices of 2 000 ([Terms of Use](http://info.arxiv.org/help/api/tou.html), [User manual](https://info.arxiv.org/help/api/user-manual.html)) | Metadata is CC0; the PDFs are not |
| Hacker News (Algolia) | No published hard limit; identify the client | Community-run index, best effort |

None of these is a general-purpose web search engine, and no keyless,
terms-compliant general search source was found. That is the reason Phase 3
plugs in SearXNG (which we host) or an optional keyed provider, instead of
pretending a free general index exists.

### SearXNG

- JSON needs `format=json` **enabled in `settings.yml`**; asking for a format
  that is not enabled returns 403, and many public instances disable it
  ([Search API](https://docs.searxng.org/dev/search_api.html)).
- A response can be HTTP 200 with `results: []` and a populated
  `unresponsive_engines` list. Zero results is therefore **not** proof of "no
  results" — Phase 3 must treat that as `blocked`.
- `limiter: true` needs Valkey and rate-limits by client IP
  ([Limiter](https://docs.searxng.org/admin/searx.limiter.html)). For a private
  instance bound to localhost, the limiter is off; that is safe only because the
  instance is not reachable from the internet.
- License is AGPL-3.0 ([repo](https://github.com/searxng/searxng)). We call it
  over HTTP as a separate process/container and ship no SearXNG code, which is
  the standard way to keep the copyleft boundary at the network edge.

### SSRF defence for a server fetcher

- Validating a hostname is not enough; the connection must go to the address
  that was validated. Otherwise DNS rebinding (public answer first, `127.0.0.1`
  second) walks straight through ([OWASP SSRF cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)).
- Node's `http.request`/`https.request` accept a `lookup` option, and whatever
  it returns is what the socket connects to; undici exposes the same hook as
  `new Agent({ connect: { lookup } })`
  ([undici Client docs](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md),
  [SSRF in Node.js](https://www.apitraffic.io/blog/ssrf-in-nodejs)).
- Reject if **any** answer is private, not just the first — a mixed A record is
  an attack, not a coincidence.
- Unwrap `::ffff:` mapped v6 before checking, and reject non-canonical numeric
  hosts (decimal `2130706433`, hex, octal) because parsers disagree about them.
- Redirects must be re-resolved and re-checked hop by hop.

### robots.txt

[RFC 9309](https://www.rfc-editor.org/rfc/rfc9309.html):

- 4xx ("unavailable") → the crawler MAY access everything.
- 5xx / network failure ("unreachable") → the crawler **MUST** assume complete
  disallow.
- Follow up to 5 redirects when fetching robots.txt.

`safe-fetch.ts` implements exactly that, caching the result per origin for an
hour. Google's documented behaviour differs in the details (it keeps a cached
copy for 30 days), which is a deliberate, documented divergence: we are a
short-lived proxy, not a search index.

### Ranking

Reciprocal rank fusion: `score(d) = Σ_r 1 / (k + rank_r(d))` with `k = 60`
fixed in the original study
([Cormack et al., SIGIR 2009](https://cormack.uwaterloo.ca/cormacksigir09-rrf.pdf)).
It needs no score calibration between sources, which is exactly the situation
when Wikipedia, GitHub and arXiv scores are incomparable. BM25 is the right
choice for the Phase 4 local index because it is term-based, incremental, and
needs no training; the RRF/BM25 split is the standard hybrid arrangement.

---

## Phase 0 — reachable and honest: **done (already in the repo), evidence added**

| Item | Problem | Change | Test | Acceptance |
| --- | --- | --- | --- | --- |
| Gate | harness tools only for `supportsWebSearch` | already `supportsSearchCapability` (tools **or** grounding) | `interaction-modes.test.ts`: tool-only, grounding-only, neither | tool-only models get the harness tools |
| Duplicate tool | two `web_search` for Anthropic | adapter skips its server tool when one is present | adapter request-body test | the body carries one `web_search` |
| Budget scope | caps/clock accumulated per conversation | `beginTurn()` on every user turn | `web-turn-budget.test.ts` fake clock | a turn three minutes later has a full budget |
| Honest failure | empty results read as success | `isError: true` on budget, search failure, 0-source research | `research-honesty.test.ts`, `tools.ts` tests | every failure is flagged |

Risk: the toggle-on-but-unavailable notice is the one part that still has no
explicit UI assertion; the capability table is covered, the notice copy is not.

---

## Phase 1 — safe server-side fetch: **done**

New `src/server/web/safe-fetch.ts`, wired into `POST /api/web/fetch` through
`executeServerFetchPage`, with the per-tenant quota in the route.

| Item | Problem | Change | First failing test | Acceptance |
| --- | --- | --- | --- | --- |
| Address policy | URL-string checks miss rebinding | resolve, classify every answer, then pin | `refuses when any resolved answer is blocked` | zero connections to a blocked address |
| DNS pinning | second lookup can differ | `lookup` pinned to the vetted address, Host/SNI unchanged | `pins the connection … (DNS rebinding)` | exactly one resolution per hop |
| Redirects | hop can escape to a private IP | manual follow, ≤ 5, re-resolve each hop | `re-validates redirects …` | the private hop is never requested |
| Redirect loop | infinite follow | counter + cap | `refuses a redirect loop` | typed failure |
| Size cap | memory blow-up | streamed byte cap, decompress-then-cap | `truncates an oversized body` | body ≤ cap, `truncated: true` |
| Deadline | slow-loris | 5 s connect / 15 s total | `reports a timeout instead of hanging` | `timeout` error |
| Content type | binary into the extractor | HTML/text/XML/RSS/Atom/JSON/PDF only | `refuses a disallowed content type` | `unsupported_type` |
| robots.txt | crawler ignores rules | fetch + parse + cache 1 h, RFC 9309 semantics | `honors robots.txt …` | disallowed path never requested |
| Politeness | bursts at one host | per-host spacing, 8 global, 30/min/tenant | quota test | 429 after the limit |
| Cache | repeat fetches | URL-keyed LRU, 60 s, conditional requests | `serves a repeat request from the cache` | second call is cache-only |

Deliberate change in behaviour: the server proxy no longer falls back to the
third-party reader on its own. Sending a URL to another company is the caller's
decision, so it stays opt-in rather than happening inside a security boundary.

Known limits: the LRU and the quota map are per process (multi-instance
deployments get N× the quota), the PDF text layer is required, and
`robots.txt` is re-fetched after the TTL even for a cached page.

---

## Phase 2 — search router and vertical providers: **done, with one item carried forward**

Re-check first, because the brief's premise was stale here too: a federated
router already exists. `createUnifiedSearchRouter` → `federatedSearchBackend`
classifies intent (`classifySearchIntent`), runs the selected backends in
parallel, fuses them with RRF (`fuseAndRankHits`, `k = 60`), dedupes by
canonical URL, and is already the default for `WebEngine`. GitHub, arXiv,
Hacker News and Wikipedia backends already existed. So Phase 2 was not a
from-scratch router.

What it actually needed, and what changed:

| Item | Problem | Change | Test | Acceptance |
| --- | --- | --- | --- | --- |
| Terms violation | the server path called `duckduckgoHtmlBackend`, scraping DuckDuckGo's HTML/Lite result pages with a **spoofed Chrome UA** | backend deleted, removed from every intent, trending news switched to the Instant Answer API | `never selects an HTML result-page scraper` (all 7 intents × both runtimes) | routing contains no SERP scraper |
| Version questions | "latest stable Node.js version" matched the *news* signal and went to HN/arXiv | new `package` intent; registries select first | `routes version questions to the registries` | intent is `package`, npm/PyPI selected |
| Registries | no npm, PyPI or StackExchange provider | `npmRegistryBackend`, `pypiBackend`, `stackExchangeBackend`, honest UA, one request each | provider fixture tests (parse, 503/404 → `[]`, UA) | registry hits, never a generic page, for version queries |
| Dead duplicate | `ServerToolExecutor.performWebSearch` was a second implementation (Gemini grounding + DDG Instant + Wikipedia) with a `ok: true, "Search returned general context"` lie — and no callers | deleted; the executor's `web_search` already delegates to `executeWebTool` → `WebEngine` | suite + typecheck | one search implementation |

Acceptance evidence: `classifySearchIntent('latest stable Node.js version').intent === 'package'`,
`selectFreeBackendsForIntent('package')` weights npm at 1.4 and Wikipedia at
0.5, and the classifier table keeps academic / code / reference / comparison /
news queries where they were. Fusion and dedupe already had their own tests in
`nextgen-search-and-news.test.ts`.

Carried forward (smaller, and not blocking the next phase):

- the `SearchProvider` interface from the brief exists in effect as
  `SearchBackend`; renaming it to add `kind` / `diagnostics` would touch every
  backend and buy little until Phase 3 adds SearXNG, which needs a `status`
  channel anyway. Do it there, once, for the provider that actually needs it.
- `no_results` diagnostics are produced by `SearchRouter` today, but the
  per-provider `blocked` vs `empty` distinction is not surfaced to the model yet.

## Phase 2c — sparse-result recovery: **done**

The retry for a sparse primary pass asked only the **first** selected free
engine, which is always the DuckDuckGo Instant Answer endpoint: an entity and
abstract lookup that answers almost no query. So the retry almost never
recovered anything, and it dropped `freshness` when it re-fused.

Now `executeServerFederatedSearch` (`src/server/web/search-service.ts`) asks the
three highest-weighted engines for the detected intent, in parallel, with the
compacted expansion query, at `0.8 ×` their primary weight, and re-fuses with
the same freshness and domain rules. It still runs only when the primary pass
returned fewer than three hits.

Evidence: `src/test/search-recovery.test.ts` (offline, `fetch` stubbed per
host). The first test fails on the previous code (`expected 0 to be greater
than 0`) and passes now; the second proves no retry fires when the primary pass
already has three hits.

Known limit: the retry still uses one expansion query. Asking several would
multiply outbound requests across engines that rate-limit by IP.

## Phase 2b — `SearchProvider` shape and provenance: **planned**

Formalize `kind: 'general' | 'vertical'`, per-provider `status`
(`ok | empty | blocked | error`) and `detail`, merge the two Wikipedia paths
into one provider, and assert provenance registration for every fused URL.

## Phase 3 — SearXNG and optional keyed providers: **next**

`SEARXNG_URL` provider with silent-zero detection (`200` + empty results +
`unresponsive_engines` ⇒ `blocked`), one retry with an alternate engine set,
fall-through to the other providers, and a minimal `docker-compose` in this
document. Optional Tavily/Brave/Marginalia/Mojeek adapters, off without a key,
with a test that keys never reach logs or error text.

## Phase 4 — local index and `web_crawl`: **planned**

Same-origin crawler, depth ≤ 2, page cap, robots honored, conditional
re-crawl, BM25 index, exposed as the `local-index` provider plus a `web_crawl`
tool with a Gemini-safe schema.

## Phase 5 — hardening: **planned**

Tool descriptions (use / don't use / limits / failure meaning), a
`RUN_WEB_SMOKE=1` live script that never runs in CI, provider/fetch counters, an
operator checklist, and a user-facing note that queries leave the machine.

---

## Non-goals

A general crawl of the open web, headless rendering (future work), embeddings,
research-engine internals, and any scraping of search-engine result pages.

## Definition of done per phase

New tests pass, `npm run typecheck` adds no error beyond the nine baselines,
`npm test` and `npm run lint` are green, and this file records the phase's
filled-in work items. Every behavioural claim in a report is labelled
mock-verified or live-verified.

## Test inventory added by Phase 1

`src/test/safe-fetch.test.ts` — 19 offline tests against a local server, with
the real blocklist active for every address except the injected loopback test
server, and a per-test resolver. No test opens a socket to the public internet.
