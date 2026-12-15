# 70-workplan - Task checklist

## 2026-12-15 Yucer chat accounting production release

PR160/main d905218a is released as v0.10.7. Owner-approved DDL15 and application
run49498931912 passed; formal image/isolated startup and original Yucer task
readback passed. Current-agent review was explicitly owner-directed and is not
independent. Full production anomaly matrix and Yucer D05/E05 remain open.
Evidence and limitations: [10](10-yucer-chat-accounting.md).


What is done and what is left. Status only - no progress narrative; the
reasoning behind a design lives in `docs/30-design/`, the reasoning behind a
deferral in `docs/60-operations/10-tech-debt.md`.

## AI05-C cancellation observation candidate (2026-12-12)

Latest Yucer AI05-D follow-up: [nonstream chat accounting](10-yucer-chat-accounting.md).
Only the independently justified Yucer path is in scope. The prior broad
all-capability candidate is local only and must not be released. The new
limited candidate still needs exact-source review, original gates and release.

Consumer: Yucer `vxture/vx-agent-yucer`, workplan186. Companion scope in this
repository is call lifecycle observation only; no platform release or new
provider probes. Current production staysv0.10.4/a70b4daa.

- [x] Optional tracked non-streaming chat header and fully scoped OBO read API
- [x] Actual adapter fetch dispatch fact, separate logical/transport/candidate IDs
- [x] Fail closed without fallback or unattended HTTP retry after observer failure
- [x] DDL/Prisma sidecar, bounded event metadata and fixed retention cleanup
- [x] Local signed-token HTTP, real socket cancellation and service-role PG tests
- [x] Meaningful regression RED proof with exact candidate bytes restored
- [x] Final affected checks and required local audit (four dimensions, no findings)
- [x] Native PG18 semantic comparison:23models/329DDLcolumns, no drift
- [ ] Isolated Docker startup: daemon works; official image pulls unfinished, bounded retry timed out
- [ ] Independent review, PR and exact-head/main original CI/actual quality gate
- [ ] Normalrelease workflow, owner production approval and live verification
- [ ] One bounded real cancellation sample and explicit recovery in Yucer

## Done

- [x] Governance base - root files, secret hygiene, SCA gate, docs skeleton,
      guardrails
- [x] CI/CD workflows and the five required checks (`quality-gate` / `build` /
      `test-coverage` / `audit` / `gitleaks`); `main` ruleset applied with
      `bypass_actors: []`
- [x] Own physical database `vx_atlas_db` - three-part DDL, column locks,
      DDL/Prisma lockstep guardrail
- [x] Deploy pipeline exercised end to end - worker-02:3100, ACR primary /
      GHCR fallback, `production` GitHub Environment, db-init, rollback
- [x] Distroless runtime image - no shell/npm/wget, `nonroot` user, no
      node_modules shipped; healthchecks probe via the node binary
- [x] S2S callee surface - `S2sAuthGuard` (RS256/JWKS, product_210 §3.3),
      `mode` + `scope` both asserted
- [x] Operator plane - `OperatorAuthGuard` on `/capability/*`; step-up
      criterion and ceremony belong to the platform catalogue and opera-bff
- [x] Tenant self-service plane `/tenancy/*` - scope derived from the token
- [x] C3 provisioning webhook - HMAC verify, dual-secret rotation, idempotent,
      per-workspace `seq` ordering (atomic check-and-write)
- [x] C2 entitlement client - built, but reads `product=atlas`, which the
      platform no longer resolves (TD-056); the gate reads by the caller's product since E4 (2026-10-04)
- [x] Own `reqlog` request/error history, 6-month retention
      with partition maintenance and a `/readyz` runway alarm; gate refusals,
      streamed responses without a usage frame, and probe traffic
      (`usage_type = 'test'`) all land in reqlog
- [x] Capability discovery `GET /.well-known/vxture-tools` incl. the §4.1a
      `endpoint` field
- [x] Provider-key vault - envelope-encrypted, add/rotate without a redeploy
- [x] A4 chat live in production - protocol-dispatched adapters
      (openai-compatible / zhipu / claude), streaming, per-model rate limiting
      (RPM + concurrency) and circuit-breaker failover
- [x] Tenant-filtered model list and `taskProfile` routing
- [x] A1 embed + A3 rerank served by Zhipu; rerank P95 measured in production
      2026-08-10 (550ms at 100 candidates) and reported to karda (karda#89)
- [x] A2 parse implemented provider-agnostically
      (`OpenAiCompatibleProvider.parseDocument`, vision-gated); endpoint
      answers an in-contract 501 until a vision model is registered (TD-003)
- [x] Model onboarding - dispatch by `protocol` with `normalizeProtocol`
      aliases, `config.wire` descriptor, schema validation on the write path,
      `GET /capability/protocols`, per-model probe self-check; an unroutable
      protocol is an explicit `503 MODEL_NOT_ROUTABLE`
- [x] Upstream calls carry an `AbortSignal` with a time-to-first-byte guard;
      a client that disconnects mid-stream aborts the upstream call. Since
      2026-10-01 a non-streaming chat or parse waits for the whole answer
      instead (bounded by `timeoutMs`, else 600 s): those upstreams send
      headers only when generation ends, and the 30 s window was failing every
      longer answer (tenderforge#69). Released as v0.7.18 (2026-10-01)
- [x] **v0.2.2 declared the stable operational baseline** (owner, 2026-08-10);
      remaining items below are scoped OUT of that baseline and gate the next
      feature version instead

## To do

Provider surface (TD-003): **not Atlas's work** (owner, 2026-10-01). Which
vendors and models are procured is the product lines' call; Atlas makes
whatever is registered reachable. A second embedding/rerank vendor, or a
vision model for parse, arrives as a product request, not as an Atlas gap.

- [x] ~~A1 / A3 second embedding / rerank vendor; A2 register a vision
      model for parse~~ - removed from this plan 2026-10-01 (see above)

Gateway capabilities ([ADR-004](../30-design/decisions/ADR-004-reject-portkey-gateway-dependency.md)):

- [ ] Load balancing across endpoints expressed as `model_policies` config
      (fallback routing and RPM/concurrency limits are live; TPM/TPD are
      declared but deliberately unenforced)
- [ ] OpenAI-shaped entry (`/v1/chat/completions`) sharing one pipeline with
      `/v1/chat`; tenant identity from the token, never the body
- [x] Cost calculation from `model_price_rules` - `GET /capability/logs/cost`
      (TD-047 part 1, 2026-08-26). Quantities only; Atlas meters, it does not
      bill. Peak/off-peak pricing and exposing the splits on `/capability/logs`
      remain open on TD-047 - the second needs a home in provider config, the
      third changes a published shape and is a three-party decision
- [x] Unify `request_records` failover grain across chat and S2S surfaces -
      one row per attempt on both, `attempt_index` carries the ordinal
      (TD-037, 2026-08-26). Failed attempts are visible, and so is what they
      cost wherever the upstream reported it - which is the empty-response case
      that started this line of work. A timeout still reports nothing, and NULL
      remains the honest answer for those

Request size and model capacity (tenderforge liaison
`vx-agent-bid/docs/80-liaison/40-2609291955`, opened 2026-09-29; reply thread
`vx-agent-tenderforge`#69):

Done:

- [x] Body ceiling 16 MiB (`MAX_REQUEST_BODY_BYTES`); X-1 codes
      `PAYLOAD_TOO_LARGE` / `REQUEST_BODY_MALFORMED`; raw body kept for the
      webhook only; an upstream 400/413/422 answered as
      `UPSTREAM_REJECTED_REQUEST` without tripping the circuit breaker (#60).
      Design: `docs/30-design/200-s2s-provider-surface.md` section 1.4
- [x] Released as v0.7.6 (2026-09-29), dev stack first; the letter's probes
      sent to production (~2 MB passes the parser, 17 MB gets the 413 envelope)
- [x] No input truncation anywhere on the chat path (checked 2026-09-29)
- [x] Letter 40 answered in `vx-agent-tenderforge`#69 - an issue in the repo
      that has to act; `docs/80-liaison/` is a frozen archive

A - missed by the first pass:

- [x] A1. Design doc section 1.4: state that the body is parsed BEFORE S2S
      auth, so an unauthenticated caller can make the process buffer up to the
      ceiling, and why that is accepted (tailnet-only)
- [x] A2. X-1 registration for `PAYLOAD_TOO_LARGE`, `REQUEST_BODY_MALFORMED`,
      `UPSTREAM_REJECTED_REQUEST`: none needed (checked 2026-09-29).
      product_251 is archived into the platform's integration rules, which
      keep no per-product code table - Atlas's published contract artifact is
      the list, and the platform conformance guard counts only `retryable`
      and the four refusal codes. X-4 vocabulary search: no existing spelling
      to collide with - platform's `VALIDATION_TOO_LARGE` is a single field's
      value, not the request body; runos has neither

B - tenderforge is waiting on these:

- [x] B1. Letter 30 checked against production (2026-09-30) and answered
      in #69: every context and output floor is met (smallest across each
      chain: 128000 on `chat/default`, 256000 on the other three; output
      128000). Temperature is the caller's to send. Thinking is not
      configured on any route - see B5
- [x] B5a. Thinking analysed (owner, 2026-09-30): a per-call request
      parameter, not a route - ADR-009 (Proposed)
- [x] B5b. ADR-009 accepted (owner, 2026-09-30); `thinking: "off"|"on"`,
      per-model `config.wire.thinking` (wire schema 3),
      `THINKING_MODE_UNSUPPORTED` / `CHAT_THINKING_INVALID`,
      `thinkingModes` on `/v1/model-routes`, applied mode echoed on both
      response paths
- [x] B5c. Production mapping written (2026-09-30, owner-authorized direct
      SQL, recorded in #74 because it bypasses the audit log): the five
      models behind tenderforge's routes carry `off`/`on`. Observed on a real
      request for Doubao Seed 2.0 lite; the DeepSeek V4 pair and Doubao 2.0
      pro / 2.1 turbo are from vendor docs. tenderforge told in #69
- [ ] B5d. An editor for `wire.thinking` in opera's model drawer, so the next
      mapping goes through the audited operator path (opera's own work; to
      be raised on the platform line)
- [x] Released as v0.7.8 (2026-09-30): ADR-009 thinking parameter and B6
      deadline; both verified on the dev stack against real Doubao
- [x] B6. `timeoutMs` is a total deadline per call: the upstream call is
      cancelled when it runs out, `504 DEADLINE_EXCEEDED`, no breaker count,
      no further fallback
- [ ] B7. Layer 2, an optional `requirements` block resolved by an
      operator-configured policy: cross-product vocabulary discussion open
      as `vxture-platform`#540 (2026-09-30); Atlas designs it after that
      settles
- [x] B2a. `max_context_tokens` vs `context_window` settled: the policy
      column is enforced by nothing (TD-054); capacity is published from the
      model's own columns
- [x] B2b. `/v1/model-routes` publishes per-route `contextWindow` /
      `maxOutputTokens` (smallest across the chain, `null` = unknown) and a
      top-level `maxRequestBytes` - code merged, not yet released
- [x] B2c. No fill needed: B1 found both columns set on all eight models
      behind tenderforge's four routes, so v0.7.7 publishes numbers
- [x] B3a. Letter 40 item 3 designed: ADR-008 (Proposed) - recognise each
      provider's refusal, no gateway token estimation, unrecognised overflow
      degrades to `UPSTREAM_REJECTED_REQUEST`
- [x] B3b. ADR-008 accepted (owner, 2026-09-29); `CONTEXT_LENGTH_EXCEEDED`
      with a code-kept signature table pinned by recorded vendor bodies.
      Doubao's signature still needs C1's real over-context request
- [x] B3c. Atlas side of TD-055: `config.wire.contextOverflow` (wire
      schema 4) - literal substrings, concatenated with the built-in list
- [ ] B3d. Opera editor for `wire.contextOverflow` (with `wire.thinking`,
      `vxture-platform`#542)
- [x] Released as v0.7.7 (2026-09-30, first release through the production
      approval gate): #65, #67, #68, #69; verified in production and on the
      dev stack against a real Doubao upstream; tenderforge told in #69
- [x] B4. tenderforge re-ran the failed interpretation in production on
      2026-09-30 and it succeeded (their v0.1.21 stopped capping the body);
      v0.1.22 adopted `thinking` / `timeoutMs` (#69)

C - verification:

- [x] C1 (Doubao). Real over-context request through the dev stack
      (2026-09-30): Doubao answers 400 `InvalidParameter` "...exceed max
      message tokens" - now a signature. Six overflows in a row, then a normal
      call is still served: the breaker exemption holds on the real path
- [ ] C1 (rest). Zhipu, DeepSeek, Claude: verified on **production
      traffic**, not dev (owner, 2026-10-01). A production read that day found
      no oversized request on any vendor yet (zero `CONTEXT_LENGTH_EXCEEDED`
      / `UPSTREAM_REJECTED_REQUEST` rows), so the signatures stand unobserved
      until real traffic carries one - re-read `reqlog.error_records` then
- [x] C2 (Doubao). 8 MB and 15 MB bodies both reached tokenization (400
      overflow, not 413): Doubao's byte cap is above 15 MB, so the 16 MiB
      ceiling does not cut in ahead of it
- [ ] C2 (rest). Zhipu, DeepSeek, MiniMax - same as C1: production
      traffic, not dev
- [x] C3. Refusals before routing are counted in the existing
      `model_request_rejections_total{code, product="unknown"}` rather than
      a second metric for the same fact

Production walkthrough (2026-09-30, v0.7.9):

- [x] Outside probes: body ceiling exact at 16 MiB, envelopes for 413 / 400,
      data plane, operator plane and `/metrics` all refuse anonymous access
- [x] Inside: the rejection counter shows exactly the walkthrough's own two
      refusals; no unhandled exceptions since the deploy; the B5c mapping is
      intact on all five models
- [x] Found: a reasoning-exhausted `maxTokens` was `PROVIDER_UNAVAILABLE`
      (retryable, breaker-counted) - now `422 OUTPUT_BUDGET_EXHAUSTED`
- [x] Found: a non-UUID `applicationId` on the product-grant lookup was a
      codeless 500 (Postgres cast error, 3x on 2026-09-28) - now
      `400 INVALID_APPLICATION_ID`
- [x] Both fixes released as v0.7.10 (2026-09-30), verified in production;
      tenderforge told in #69 (reasoning cost, probe budget), yucer in
      `vx-agent-yucer`#525 (`applicationId: "yucer-diagnostics"` is not a
      UUID)
- [x] Observed: tenderforge's `chat/deterministic` on `deepseek-v4-pro`
      averaged 4137 output tokens, 3232 of them reasoning, p95 94 s. Re-read
      in production 2026-10-01: from 09-30 02:00Z (their `thinking: "off"`)
      the same model reports 0 reasoning tokens and averages 4.5-5.9 s per
      call, against 47-49 s before; calls on `chat/reasoning` still reason,
      as asked. The mapping is now observed on `deepseek-v4-pro` (off and
      on), `deepseek-v4-flash` and `doubao-seed-2-0-lite-260428` (off)

D - raised during this work:

- [ ] D1. After the repo returns to private: run
      `pnpm audit:run --only platform-claims` and confirm branch protection
      and the production approval gate against the live state
- [ ] D2. Owner decision: review repository content for anything that
      should not have been public during the 2026-09-29 visibility change
- [x] D3. `RATE_LIMITED` lost `retryAfterMs` (found 2026-08-18, never
      registered): the quota gate throws without a `requestId`, so
      `enrichRuntimeError` rebuilt the error and copied only `modelCode` /
      `provider` - no body field, so no `Retry-After` header, while
      `200-s2s-provider-surface.md` and letter 10 to karda promised both.
      Fixed 2026-09-30 with a test through `chat()`, seen red first
- [x] Released as v0.7.11 (2026-09-30, `ba521e8`): dev stack showed v0.7.10
      answering 429 with no `Retry-After` and v0.7.11 with `Retry-After: 59` /
      `retryAfterMs: 58198`; production deploy verified (health, provenance,
      readiness, limits). Not reproduced in production - that needs a
      rate-limit policy written there, not authorized for this change

E - usage reaches the platform (ADR-010, owner 2026-09-30):

- [x] E1. Root cause: consume names `product: "atlas"`, removed from the
      platform catalog on 2026-09-23, so every report is `400 unknown_product`
      (TD-056). Raised: vxture-platform#547 (receiving shape, doc fixes),
      `vxture-arda`#214 (doc fixes), `vx-agent-tenderforge`#69 (told)
- [x] E2. A refused consume names the platform's reason in the log and counts
      it in `platform_consume_outcomes_total{metric,outcome,reason}`
- [x] E3. Capture cache-write tokens in the adapters, plus a `reqlog` column
      through db-init - done as part of usage-record batch 1 below
- [x] E3b. Usage-record batch 1 (P0 of the 62-dimension checklist): `incr/04`
      adds upstream id / model / raw usage / finish reason (normalized + native)
      / usage source / cache writes (with the 1-hour split) to every reqlog row
      that reached an upstream, chat and S2S; the Claude adapter now counts
      cache read + write inside `input_tokens` (it stored Anthropic's
      cache-exclusive figure), and its streaming path no longer drops the cache
      read. Batches 2-4 (P1-P3) follow in that order. Released as v0.7.13
      (2026-09-30, db-init first)
- [x] E3c. Usage-record batch 2 (P1): `incr/05` adds started_at, first_token_at,
      selector kind/value, provider key alias, thinking mode, max_tokens,
      streamed, cancelled_by, and the row's own upstream_cost / currency /
      price_rule_id / pricing_window, priced by the rule in force at started_at
      with the rollup's formula (now one shared `priceUsage`). Completion and
      TTFT are derived (started_at + latency_ms, first_token_at - started_at).
      K1: `reqlog_write_failures_total{table,reason}` - a failing reqlog write
      was a warn line only, which is how the dev database lost a month of rows
      unseen. Cache writes are costed at the input rate until TD-057.
      Released as v0.7.14 (2026-09-30, db-init first)
- [x] E3d. Usage-record batch 3 (P2): `incr/06` adds token_jti, deploy_stage,
      model_behavior_version, tool_count / tool_calls_made, message_count,
      vector_count / vector_dimension to reqlog, and cache-write rates to price
      rules (TD-057's Atlas half) - priced in the shared `priceUsage`. The cost
      rollup now places a row in time by `started_at` (created_at only for rows
      before incr/05). Reclassified as reserved, because Atlas has no such input
      today: image/audio/file counts and per-modality tokens (chat content is
      text only), tool-use prompt tokens (Gemini only), reasoning budget
      (thinking is off/on only). Released as v0.7.15 (2026-09-30, db-init
      first)
- [x] E3e. Usage-record batch 4 (owner: build all 12; ADR-011): `incr/07`
      adds the last 17 columns (upstream host, service tier, batch, reasoning
      budget, image/audio/file inputs, modality tokens, tool-use prompt tokens,
      web search calls, generated media, content filtered, queue wait) and
      `dimension_status` - for every NULL usage dimension, why, in an
      eight-word vocabulary the database enforces. Adapters declare what their
      protocol lacks; a test fails CI on any unregistered nullable column.
      Released as v0.7.16 (2026-10-01, db-init first)
- [x] E3f. A vendor usage field Atlas does not map is counted
      (`upstream_usage_unmapped_keys_total{provider,key}`) and warned once.
      An adapter's `not_supported` declaration was a claim nothing checked;
      a vendor that starts reporting a new figure now names it. Known fields:
      `service/src/reqlog/usage-keys.ts`. Released as v0.7.17 (2026-10-01)
- [x] E4. Report under the caller's product with raw tokens in four
      dimensions (`reportTokens`, the shape vxture-platform ADR-013 / #581
      settled on: the same `POST /usage/consume`, a `tokens` body,
      `request_id` + `attempt_index` as the idempotency key, `occurred_at` =
      started_at, rerank candidates and parse pages as their own units), and
      the C2 read and quota gate by the caller's product. The platform
      converts to `ai.credit` and deducts; a report it recorded without
      charging (`credit_skip_reason`) leaves `usage_event_id` empty as
      `not_applicable`, correlated by `request_id`. Released as v0.7.31
      (2026-10-04)
- [x] E5. Backfill: `scripts/ops/backfill-token-usage.mjs --before <switch
      instant> --apply` replays served rows with `usage_event_id IS NULL` as
      `backfill: true` - recorded by the platform, not deducted (ADR-013 D7).
      Rerank pool sizes are unrecoverable for refused rows (`billed_amount`
      was written only on acceptance); those go out with their upstream
      token usage or are counted as skipped. Runs against production once the
      platform side is deployed and the callers exist in its catalog
- [x] E6. Price rules mean the vendor's price, written from the admin console
      (ADR-012); the platform's "sales price" wording and the admin form's
      missing cache-write fields raised as vxture-platform#554
- [x] E8. A failed upstream call is counted by vendor and HTTP status
      (`upstream_http_errors_total{provider,status,class}`), and a 401/402/403
      says in its error text that it is a vendor-account problem. Found on
      production 2026-10-01: DeepSeek had answered **402** sixteen times since
      09-30 (account balance), every one filed as `PROVIDER_UNAVAILABLE` and
      absorbed by failover to Doubao, so nothing named it. Released as
      v0.7.19 (2026-10-01). Topping up the DeepSeek account is the owner's
- [x] E9. Upstream 429 and account failures answer the caller correctly
      (owner, 2026-10-02, after the evening of 10-01: on `chat/fast` Doubao
      answered 429 under tenderforge's burst, the breaker took it out for
      30 s, every request fell through to a DeepSeek account answering 402,
      and 180 of 188 calls failed - all marked retryable, so they were retried
      into the same wall). Upstream 429 -> `RATE_LIMITED` with the vendor's
      Retry-After, outside the breaker; 401/402/403, **and a 429 whose body
      names an account limit** -> `UPSTREAM_ACCOUNT_REFUSED` (new, not
      retryable); a mixed chain reports the retryable failure. The container
      check on 2026-10-02 hit a real Doubao 429 and it was not throttling: it
      was `SetLimitExceeded`, a usage cap on the account that paused
      `doubao-seed-2-0-lite` ("Safe Experience Mode"). So on `chat/fast` both
      the primary and the fallback were accounts the owner has to fix. The
      S2S path now normalises each attempt, so the status metric counts every
      attempt, not only the last. **Contract fingerprint moves** (53 codes).
      Released as v0.7.20 (2026-10-02); consumers told: tenderforge#69,
      yucer#525, karda#206, vxtpl#98
- [ ] E7. Operators enter vendor prices (production has none, 2026-10-01).
      Then: confirm new rows are priced, and decide whether to price the
      earlier rows with the same formula
- [x] Decided 2026-10-01: rows written before a dimension existed are not
      backfilled with derived values. reqlog is append-only, and what was never
      captured cannot be derived

F - service health monitoring (ADR-013, design 120; owner 2026-10-02):

- [x] F0. Design and ADR. Owner decisions: probe every 10 minutes with the
      smallest call; balance warning on a minimum amount OR a minimum number of
      projected days, whichever first; notices to admin only for now
- [x] F1a (P0). Durable state per vendor model and per route (`health`
      schema, `incr/08`), route severity decided at the moment a model changes,
      transition events, `GET /capability/health[/events]`, `/readyz`
      `routeHealth`; fed by every real call on the chat and S2S paths.
      Released as v0.7.21 (2026-10-02; db-init `incr/08` first, its
      column-lock check fixed to derive the schemas from the baseline, #101).
      Production had no call in the first minutes after deploy, so the tables
      were still empty - the idle blind spot F1b closes
- [x] F1b (P0). Active probes for idle probe targets (route-named models
      plus models seen), the smallest call per model type, every 60 minutes by
      default (owner lowered it from 10 the same day: probes spend tokens); `health.probe_settings` (`incr/09`) with model -> vendor ->
      `.env` -> built-in resolution, `GET`/`PATCH /capability/health-settings`
      reporting each value's source; `unknown` after two silent intervals
      (quietly, `ok` models only). Released as v0.7.23 (2026-10-02; db-init
      `incr/09` first; v0.7.22 was cancelled before deploy - it carried the
      10-minute default). The first production pass: DeepSeek v4 flash / pro ok
      after the top-up; `doubao-seed-2-0-lite` still paused by the account
      cap (`chat/fast`, `chat/extract` degraded, served by their fallbacks);
      `doubao-pro-32k` 404 (`embedding/default`'s fallback - and a chat model)
- [x] F2 (P1). Vendor balance warnings: DeepSeek read hourly
      (`/user/balance`, the call key), either threshold warns (amount, or
      days left from the 7-day decline, top-ups excluded), samples in
      `health.balance_samples` (`incr/10`), thresholds per vendor in
      `health.probe_settings` from opera, `vendors[]` on
      `/capability/health`, `subjectKind: vendor` events. Volcengine (needs
      billing AK/SK) and Zhipu (no API) reported `not_supported` with the
      reason, and refuse thresholds. `unreachable` split out of
      `unavailable`; Zhipu `429` business codes (`1113`, `1308`-`1321`) are
      `account`. Released as v0.7.24 (2026-10-02; db-init `incr/10` first,
      102/102 column grants). The container gate caught the reader using a
      keyless model and was fixed before merge. First production pass:
      DeepSeek CNY 47.55, below the CNY 100 default -> `balance_low`
      (warning); doubao, zhipu and openai (`sub-api.i-tudou.com`)
      `not_supported` with the reason
- [x] F3 (P2). Configuration checks: routes naming a model that cannot
      serve them (wrong type, missing, inactive, no key) reported in
      `/capability/health` `routes[].configIssues` and `/readyz`, and counted
      in the route's state; probes skip a keyless model instead of filing a
      vendor 401. Released as v0.7.25 (2026-10-02, no DDL). Production
      `/readyz` names six routes: `embedding/default` / `fast` / `quality`,
      `rerank/default` / `fast` (chat fallback) and `rerank/quality` (chat
      primary); no route down; keyless probes 0
- [x] F3a. Refuse a wrong-type route at write time (ADR-014, owner
      2026-10-03; replaces the "any model" contract). Released as v0.7.26
- [x] F3d. Re-judge every route once a minute, so a route edit is an event.
      Found 2026-10-03 when clearing the chat fallbacks left `chat/fast` and
      `chat/extract` down but stored as `degraded`. Released as v0.7.27;
      production wrote both `degraded -> down` (critical) within a minute
- [ ] F3c (operator, opera). Fix the six routes (owner, 2026-10-03). Done
      for embedding / rerank - `routesMisconfigured` empty on v0.7.26. The
      same edit also cleared all six CHAT fallbacks, leaving `chat/fast` and
      `chat/extract` down; restore them (`chat/fast` -> `deepseek-v4-flash`,
      `chat/extract` -> `glm-5.2`, `chat/default` -> `doubao-seed-2-1-turbo`,
      `chat/deterministic` / `chat/reasoning` -> `doubao-seed-2-0-pro-260215`,
      `chat/vision` -> `deepseek-v4-pro`)
- [x] F3b-A (P2). Atlas's own components as health subjects
      (`subjectKind: atlas`, `incr/11`): `usage_reporting`, `request_log`,
      `partitions`, on the same events and `/capability/health` `atlas[]`.
      Released as v0.7.29 (2026-10-03; db-init `incr/11` first, 102/102).
      Production: `partitions` ok (13 months). `usage_reporting` unverified
      until real traffic - it should turn `failing` on the third refused
      consume (TD-056)
- [x] F3b-B (P2). Degradation (model state `degraded`, warning; routes
      still count it as serving): empty answers (3 in a row; were "not a
      health signal" before) and slowness - last 10 calls vs the 7 days
      before, per output token for chat, 3x to enter and under 2x to leave.
      No configuration, no DDL. Released as v0.7.30 (2026-10-03); the
      first production pass ran clean, no model with enough calls for a
      verdict yet. Completed empty streams now feed the same signal, with
      reasoning-only length exhaustion excluded. Released as v0.9.2
      (2026-10-23); exact-image Docker/HTTP regression and production version,
      health and readiness verified without production fault injection
      (vxture-atlas#123).
- [ ] F4 (platform). Server-side watcher, events into admin notices, admin
      state view, opera request log showing error code and message - raised
      on the platform repo

Platform-side, not this repo's write-scope:

- [ ] Remaining S2S callers - admin-bff, varda (TD-004)
- [ ] ~~`taskProfile` field in the opera grants UI~~ **Withdrawn 2026-08-27**
      (TD-009/TD-052): that would be building UI for the retiring tenant
      axis. A product wants `endpointCode`, whose grants already have CRUD.
      Withdrawn on `vxture-platform#52`
- [ ] ~~Published `atlas` plan_version so the quota gate can deny
      uncovered workspaces~~ - superseded 2026-09-30: L0/L1 are not in the
      product catalog, so there will be no `atlas` plan. The quota read moves
      to the caller's product with E4 (TD-016)
- [x] Action-ref pinning, enforced rather than performed - third-party
      `uses:` refs must be a 40-character SHA carrying a version comment,
      checked by `check-workflows` including composite actions
      (2026-08-26). TD-026 closed on 2026-08-16 by pinning the seven refs;
      until now nothing stopped the eighth from arriving on a tag. This
      line said "blocked" for ten days after the work it describes had
      already been done. First-party `actions/*` refs stay on tags on
      purpose and the count is printed on every run; the org-wide rule is
      still the platform line's to publish (`vxture-platform`#188).

Housekeeping:

- [ ] Beta tier - needs a dedicated host (TD-001)
- [ ] Move `reqlog.ensure_partitions` / `drop_expired_partitions` onto the
      platform's `db-maintenance.yml`; the manual twice-yearly db-init cadence
      works and is alarmed, so this is convenience, not a blocker
- [ ] Own admin/console regression against the network path - karda has proven
      the S2S chain, the BFF/console side has not been re-run

## Cross-product research recovery

- [ ] [#141](https://github.com/vxture-foundation/vxture-atlas/issues/141):
  compatible tool routing, explicit unsupported error, route support diagnostics
  ([ADR-015](../30-design/decisions/ADR-015-tool-requests-require-compatible-candidates.md));
  local tests (1698 pass, 2 existing skips), types, lint, build and all ten
  guardrails pass; mutation audit and production rollout pending.
- Related: Runos [#130](https://github.com/vxture-foundation/vxture-runos/issues/130),
  [#131](https://github.com/vxture-foundation/vxture-runos/issues/131),
  yucer [PR #643](https://github.com/vxture/vx-agent-yucer/pull/643).
