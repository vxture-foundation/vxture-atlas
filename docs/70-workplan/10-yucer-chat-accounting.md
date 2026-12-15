# Yucer nonstream chat accounting

## Current correction: usage verification only (2026-12-15)

The owner explicitly corrected scope to usage correctness only. Rate, cost,
Credit conversion and carry tests were an agent-added scope error and are removed
from this iteration. They are not pending acceptance conditions. The Platform
baseline49534681307 was cancelled with zero executed steps and zero queries.
The previous six-request financial diagnostic is withdrawn and must not run.

The revised candidate has four short-input, single-use usage cases: no inference
repeat after response loss; actual fallback candidate usage; controlled partial
usage with unknown dimensions preserved; original-payload/key report recovery.
Remove both large carry requests and all financial fields from QA readback.
Expose submitted input/output/cache counts, supplier normalized/raw counts and
the original token-event receipt only. Platform billing semantics stay internal
and unchanged; no new Platform change/query is required for product acceptance.
Production usage evidence and final D05/E05 review remain open.


## Withdrawn history: fixed production acceptance window (2026-12-15)

The owner retained all five Yucer production anomaly cases in this iteration.
For partial usage the owner explicitly accepts a controlled production handoff
failure while retaining the absence of a natural vendor partial-report sample.
Six fixed logical requests use the original QA actor/tenant/workspace/task only;
normal OBO authorization remains mandatory. Execution expires at 2026-12-19
08:00 UTC. Same-owner metadata remains readable after expiry. No new DDL,
dependency, global routing, operations permission or unrelated capability change.

An ordinary caller-side gateway502 after actual completion must not cause a
second transport POST. Existing authorized chat/fast supplies the fallback case;
candidate codes/providers, thinking compatibility, fixed input and output caps
fail closed before generation. Existing lifecycle tombstones prevent a second
physical inference for each fixed case. The six logical requests allow at most
seven provider candidates, each capped at64 output tokens; no background memory
or tools. A fresh Platform rate/carry baseline precedes the samples.

The partial case preserves the real original vendor receipt and only projects
its genuinely stated input into a deliberately interrupted normalized handoff.
Missing normalized dimensions remain NULL, no fabricated complete C3 fact is
sent, and this is explicitly not a natural provider failure or its invoice.
Only the first committed receipt of the fixed receipt-loss case is dropped;
the existing outbox must retry the original payload/key without another model.
Controlled faults use their own metric and do not mark the supplier unhealthy.
The fixed same-owner read surface returns bounded metadata and token counts,
never prompts, answers, credentials, URLs or raw vendor bodies. Physical-key
derivation excludes another actor's records in the same workspace.

Local checks:1844 ordinary passed/27conditional skipped,15 actual PostgreSQL
cases including lost-ack recovery and fixed-scope readback; type/guard checks,
compiled source mounted into the unchanged runtime image, full ordered DDL,
nonroot/internal health+ready and cleanup passed. This is not the future formal
release image or completed production acceptance. PR/main gates, exact image,
owner production approval and all five actual samples remain required. Platform
has only two proposed read-only files outside its repository, no app release.

## Released baseline

Status: PR160 normally merged as d905218a615f8e5342733a9d2a091f9574b3bdbf,
released as v0.10.7 on 2026-12-15. It follows the necessity review for Yucer
AI05-D; the earlier broad all-capability candidate was rejected and stayed local.
The original final child review was system-rejected; the owner subsequently
explicitly authorized the current development agent to review this scope.
That review found no blocking source issue and is recorded as NOT independent.
Full production anomaly acceptance and Yucer D05/E05 remain open.

## Necessary scope

Only Yucer nonstream chat receives an independent physical metering identity.
Each actual inbound invocation has a new identity; fallback candidate ordinals
remain separate within it. Logical task/request identities remain in reqlog,
with additive physical and metering keys. This is not global inference
idempotency and does not claim that repeating a logical request cannot generate
again. Yucer PR902 separately prevents automatic repetition unless the existing
scoped lifecycle record proves that the original transport never dispatched.

Complete measured failure usage is reported with existing C3 outcome=failed,
which records a raw fact without customer credit deduction. Partial/absent usage
keeps unknown dimensions NULL. A transport failure with no known supplier
outcome ends the Yucer fallback chain. Other products, operations cost subjects,
streaming, embed, parse and rerank retain their existing paths.

One new table stores only known measured payloads and their original scope,
fixed payload hash, physical/metering key and delivery receipt. A worker retries
only these payloads, never a supplier call: eight tries, 24-hour automatic window,
bounded leases, indexed pending/retention scans and explicit exhausted backlog. Delivered payloads expire after
30 days; immutable metadata and receipt remain. Unresolved facts are retained.
If initial persistence fails, one ordinary same-key C3 delivery is attempted;
the loss of durable recovery is explicitly logged/counted. A missing/negative/fractional deduction never counts as measured zero; explicit
no-charge skip reasons remain distinct. Known model answers
and known C3 receipts are preserved if auxiliary acknowledgement writes fail.
No response body, prompt, model credential or authorization token is stored.

Operator log reads expose a current receipt projection beside original
append-only log facts. An unavailable projection is explicit, and scope joins
require physical identity, candidate, workspace, task and logical request.

## Acceptance

- [x] Required Node24 tests, types and build; failed/partial/unknown and answer preservation
- [x] Full ordered DDL under actual nonsuperuser atlas_svc; identity/payload/receipt locks
- [x] Restart-safe same-payload delivery, concurrent leases and scope-negative cases
- [x] Automatic retry cutoff, retention and current receipt projection
- [x] DDL/Prisma lockstep and actual PostgreSQL initialization/replay in Docker
- [x] Isolated candidate bundle startup and restored negative controls
- [x] Four-dimension local audit on clean synced head; zero findings within stated scope
- [x] User-directed current-agent source review (not independent), exact PR/main original gates and actual Sonar
- [x] Exact synced PR and formal release image startup; actual scan baseline checked
- [x] Owner-approved production DDL and application release
- [ ] Bounded actual production samples and Yucer D05/E05 closure

Synthetic failures are engineering evidence, not proof of production financial
loss or supplier cancellation acknowledgement. Existing request logs remain
immutable; this patch does not replay historical billing or repair old data.

## Production release evidence

PR160 was synced normally with main e4f57e8 (other-task v0.10.6), preserving
operations recovery and shared-host image-cleanup changes. Reviewed49662db and
squash maind905218 have the same tree. The candidate's changed lines remained
the same; 25 non-CI source files remained byte-identical.

After sync: 1,835 ordinary tests passed /25 conditional skips; 13 targeted real
PostgreSQL18 tests ran as nonsuperuser atlas_svc with zero skip and full ordered
DDL. Types, clean-tree four-dimension audit, original five PR/main checks and
actual Sonar passed (PR89.5% new coverage, zero new issues/hotspots/duplication).

Owner-approved DDL run49493816087 attempt1 applied increment15 and verified
23/23 baseline tables plus120/120 column grants. No recreate/history replay.
Normal release49498885909 selected v0.10.7/d905218; owner-approved deploy49498931912
attempt1 completed successfully. Production health/readiness/resource checks
passed twice. The original task in Yucer183 still restored revision3/two messages/
one turn with its existing answer and request; no new model send/business write.

Formal manifest sha256:f881a1e87b4a0f22ad7004c879135aacb7777d314aeefedc48715902922d6e94;
config sha256:ffd37ef2fced1adf514c868ab4608128ec16cb3ae927969f1a17398d1b9f2c47;
buildTime2026-12-15T08:36:16Z. Official Docker download/save verified raw
manifest/config plus25 layer hashes/sizes/uncompressed DiffIDs. Full ordered
DDL startup on an internal network served exact version/SHA/buildTime at
healthz/readyz200 as uid65532; task containers/network and archive were removed.
Anonymous GHCR token read401 stayed failed; authenticated Docker verification
is not presented as anonymous direct registry access. ACR relies original
workflow and actual host pull, not a local direct ACR read.

Trivy has41 existing findings (27MEDIUM/12LOW/2UNKNOWN), zero HIGH/CRITICAL;
new versus synced candidate0, not zero vulnerabilities. Atlas intentionally
sets DEPLOY_STAGE at runtime (Dockerfile82); the image's dev default and absent
full revision label are not defects. FullSHA is bound by the exact build/tag;
shortSHA and runtime production override matched actual isolated health.

The host's deployed-digest log was partially masked and local tailnet read was
unavailable. Owner-approved existing read-only logs49501074806/service=app/tail=0
succeeded: actual sha-d905218 container imageID and RepoDigest visible segments
match the formal image, but GitHub still masks the full string. Complete host
digest was not independently read unredacted. No application log body was read,
and the same query was not rerun.
This does not close real provider retry/fallback/partial, same-payload report
recovery or chronological carry-threshold evidence. Supplier cancellation ACK/
usage/cost unknown and AI06 six deferred cases remain unchanged.

## Documentation follow-up CI readiness fix

The documentation PR's first CI run49502524306 passed1,848 tests but failed
before the separate operations database tests: pg_isready accepted the Docker
entrypoint's temporary Unix-socket server before the exact database was ready.
The wait now requires a successful SELECT1 against the final TCP server and
exact database. A local isolated PG18 negative control observes the old check
passing during initialization while the new query refuses; the same new query
passes after initialization. This changes CI readiness only, not production.
The failed run remains evidence and is not rewritten as passed.
