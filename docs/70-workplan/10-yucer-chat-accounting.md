# Yucer nonstream chat accounting

Status: local candidate, not released. This follows the independent necessity
review requested while completing Yucer AI05-D. The earlier broad 27-file
all-capability candidate was rejected and remains local only.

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
- [ ] Four-dimension local audit on a clean commit
- [ ] Independent exact-source review, original PR/main gates and actual Sonar
- [ ] Exact PR/release image startup and security verification
- [ ] Owner-approved production DDL and application release
- [ ] Bounded actual production samples and Yucer D05/E05 closure

Synthetic failures are engineering evidence, not proof of production financial
loss or supplier cancellation acknowledgement. Existing request logs remain
immutable; this patch does not replay historical billing or repair old data.
