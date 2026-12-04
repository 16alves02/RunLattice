# Free Infrastructure Migration: Compatibility Audit and Implementation Plan

## Status

- Working branch: `migration/free-infrastructure-audit`
- Production: unchanged
- Railway Web, Worker, and Redis: retain until migration acceptance criteria pass
- Supabase extensions: inspected only; `pgmq`, `pg_cron`, and `pg_net` are available but not installed
- This document records the compatibility findings before implementation. It does not authorize production changes or resource deletion.

## Executive decision

The migration is feasible, but it is not a drop-in replacement.

1. BullMQ/Redis can be replaced by PostgreSQL-backed PGMQ only after replacing the current Node worker lifecycle, scheduler, and queue semantics.
2. The Next.js App Router application can be deployed through the Cloudflare OpenNext adapter, but the current Prisma singleton and Node-oriented worker cannot be moved unchanged.
3. A free-tier deployment can support an initial controlled workload, subject to strict quotas, bounded execution time, email-provider restrictions, Supabase project pausing, and external API costs.

## Verified current implementation

### Queue and dispatch

- `src/lib/queue.ts` creates a BullMQ `workflow-runs` queue using `REDIS_URL`.
- `src/lib/outbox.ts` reads up to 25 undispatched `WorkflowRunOutbox` records in creation order, adds BullMQ jobs using `runId` as deterministic `jobId`, then marks the outbox row dispatched.
- The outbox dispatcher currently runs every 2 seconds in `worker/index.ts`.
- The outbox pattern is a useful durable intent record, but its current dispatch operation is not an atomic PostgreSQL-to-PGMQ transaction. The new implementation must explicitly handle the crash window between publishing a message and marking the outbox row dispatched.

### Execution worker

- `worker/index.ts` is a long-lived Node.js process using BullMQ `Worker`, Prisma Client, Node `crypto`, `Buffer`, timers, process signal handlers, and `job.updateProgress()`.
- Current BullMQ worker concurrency is 10.
- Workspace plan concurrency is separately enforced with a PostgreSQL advisory transaction lock and a count of active runs.
- A run is claimed by changing `QUEUED` to `RUNNING` and assigning a random `leaseToken`.
- A heartbeat is written every 20 seconds. Stale runs are recovered after a 5-minute heartbeat timeout.
- The workflow is executed sequentially in one worker invocation. Each node creates a `WorkflowRunStep` ledger row and checks lease ownership before execution.
- External action timeouts include 10 seconds for Discord and 15 seconds for Slack/Gmail/Google Sheets operations.
- Unknown external outcomes are deliberately not replayed automatically. The replacement must preserve this safety property.
- When workspace concurrency is exhausted, BullMQ currently requeues the run with a 5-second delay. A replacement must provide bounded delayed retry without a hot polling loop.

### Scheduling

- `src/lib/schedule.ts` uses BullMQ Job Schedulers with cron expression and IANA timezone.
- `worker/index.ts` synchronizes all active scheduled workflows on startup and every 60 seconds.
- Scheduled jobs create quota-bound `WorkflowRun` records and associated outbox rows.
- A replacement must preserve timezone/DST behavior, schedule edits/deactivation, quota admission, and duplicate prevention. A single global cron tick must not create duplicate runs after retries or overlapping invocations.

### Existing persistence and reliability primitives

The Prisma schema already includes:
- `WorkflowRun` with status, input/output, heartbeat, and lease token.
- `WorkflowRunOutbox` with unique run ID, dispatch timestamp, attempt count, and last error.
- `WorkflowRunStep` with unique (run, node, attempt) and persisted step result.
- `WebhookDelivery` with unique (workflow, delivery ID).

Existing helpers:
- `src/lib/run-lease.ts` serializes lease validation and step creation with a row lock.
- `src/lib/run-recovery.ts` marks stale runs failed and marks an interrupted external action as `OUTCOME_UNKNOWN`, without replaying it.
- `src/lib/run-quota.ts` enforces monthly quota when creating runs.

These should be retained or deliberately replaced with equivalent transactional guarantees, not bypassed.

## Target architecture

- Cloudflare Workers + OpenNext: Next.js web application and request/response APIs.
- Supabase PostgreSQL: primary relational database.
- Supabase Queues (PGMQ): durable queue storage.
- Supabase Cron: periodic schedule and recovery dispatcher, not a per-run two-second polling loop.
- Supabase Edge Functions: bounded queue consumption / workflow-step execution, subject to runtime compatibility tests.
- Resend: optional transactional email provider; production email still requires a verified sender/domain.
- Stripe and user-connected provider APIs remain external integrations, with their own usage limits and fees.

## Critical design constraint: execution must become resumable

The current worker executes an entire workflow in one Node process. Supabase Edge Functions have bounded execution time and do not provide a permanently running worker process.

Before switching queue providers, refactor execution into bounded, persisted units:
1. Claim a queued run transactionally and acquire a lease.
2. Load and validate the workflow definition.
3. Execute at most one node (or a strictly bounded small batch) per invocation.
4. Persist the step result and next execution cursor atomically.
5. Enqueue or schedule the next continuation.
6. Release/renew the lease and heartbeat.
7. Mark terminal status only after all nodes complete.
8. Treat an interrupted external action as outcome-unknown unless the provider supports a safe idempotency key.

This is a material execution-engine refactor. It is not safe to port the current `worker/index.ts` wholesale into an Edge Function.

## Cloudflare compatibility work

The current web application uses Next.js 16.4.5, React 19, Prisma 6.7, and Better Auth 1.7.

Required proof-of-compatibility tasks:
- Add and configure the OpenNext Cloudflare adapter and Wrangler configuration.
- Generate a Cloudflare-compatible Prisma client and use a supported PostgreSQL connection strategy (evaluate Hyperdrive and Prisma's PostgreSQL driver adapter).
- Remove reliance on a process-global Prisma singleton where the Cloudflare runtime requires request-scoped bindings/clients.
- Verify Better Auth Prisma adapter behavior, session cookies, trusted origins, password hashing, rate limiting, organization plugin, and two-factor flows on the actual Workers runtime.
- Audit Node built-ins, native modules, image optimization, filesystem assumptions, and package bundle size.
- Run a production OpenNext build and deploy a non-production preview before considering production cutover.

A successful Next.js build alone is insufficient. Runtime smoke tests are required.

## Free-tier guardrails

- Do not use a two-second scheduled invocation for outbox dispatch; it creates excessive invocation volume.
- Use batched, bounded queue consumers and a slower periodic recovery tick.
- Keep each Edge Function invocation within its CPU and wall-clock limits. Persist continuation state rather than keeping a workflow alive.
- Set explicit per-workspace limits for queued runs, concurrent runs, execution duration, step count, payload size, and monthly usage.
- Add retention/cleanup policies for completed runs, steps, queue messages, webhook deliveries, and logs to protect database storage.
- Plan for Supabase Free inactivity pausing and lack of automatic backups; define manual export/backup procedure.
- Do not claim production email signup works until a verified sender and deliverability test exist.
- AI must remain BYOK or disabled unless a funded provider budget is explicitly approved.
- Stripe transaction fees and third-party API quotas are not infrastructure-free.

## Required acceptance tests before cutover

### Queue and execution
- Manual run is delivered once under normal operation.
- Duplicate outbox dispatch does not create duplicate execution.
- Crash after message publish but before outbox acknowledgement is safe.
- Concurrent consumers cannot claim the same run.
- Workspace concurrency limits are enforced across simultaneous invocations.
- A run progresses through multiple nodes using persisted continuation state.
- Condition true/false branches behave identically to the current engine.
- Delayed capacity retry is bounded and does not spin.
- Failed steps persist the same useful diagnostics.
- Stale lease recovery marks interrupted external actions outcome-unknown and never silently replays them.
- Cancellation and workflow deactivation are respected.

### Scheduling and webhooks
- Cron timezone and daylight-saving transitions are correct.
- Editing/deactivating a schedule invalidates the previous schedule.
- Overlapping scheduler invocations do not create duplicate runs.
- Schedule-created runs still enforce plan quotas.
- Signed webhook timestamp/HMAC validation remains unchanged.
- Duplicate webhook delivery IDs remain idempotent.
- Oversized or invalid webhook payloads remain rejected.

### Integrations and authentication
- Discord, Slack, Gmail, Google Sheets read/write, and HTTP actions pass integration tests.
- OAuth refresh and rotated Slack refresh-token persistence remain correct.
- Encrypted credentials remain isolated by organization.
- Better Auth signup, sign-in, session refresh, sign-out, password reset, email verification, organization membership, and 2FA pass on Cloudflare.
- Rate limits and trusted origins are verified in the deployed runtime.

### Cloudflare runtime
- OpenNext production build succeeds.
- Worker bundle is within the applicable free-tier size limit.
- Login, dashboard, workflow editor, API routes, webhook route, and health route pass smoke tests.
- Prisma connection reuse and pool behavior are load-tested.
- No unsupported Node API or native dependency is reached at runtime.

## Migration order

1. Preserve the current production deployment and keep Redis available.
2. Extract workflow execution from the BullMQ worker into a runtime-neutral, testable execution service.
3. Add persisted execution cursor/continuation state and tests before changing queue technology.
4. Implement PGMQ enqueue/consume/ack/retry semantics and transactional idempotency.
5. Replace BullMQ scheduling with database-backed schedule records plus Supabase Cron dispatcher.
6. Run queue, execution, schedule, webhook, and integration tests against a non-production Supabase schema/project.
7. Prepare OpenNext/Cloudflare compatibility changes independently.
8. Deploy a non-production Cloudflare preview and verify Better Auth + Prisma.
9. Run end-to-end tests across the full target architecture.
10. Only after explicit acceptance: migrate production data/configuration, switch traffic, observe, then remove Railway services and Redis last.

## Rollback rule

Until the new architecture passes all acceptance tests, Railway Web, Worker, Redis, their environment variables, and the Redis volume must remain intact. No production extension activation, database migration, credential rotation, service deletion, or volume deletion is part of this audit commit.

## Implementation progress (2026-12-02)

### Completed on the migration branch

- Added `WorkflowRunPublisher` as a provider-neutral queue boundary.
- Decoupled outbox dispatch from the BullMQ API; the current BullMQ worker is now an adapter behind that boundary.
- Added nullable `WorkflowRun.currentNodeId` and `WorkflowRun.executionContext` fields with a dedicated additive migration.
- Added `persistRunStepCheckpoint`, which locks the run row, verifies the lease, and persists the completed step plus the next node/context/output in one database transaction.
- Updated the current worker to use the atomic checkpoint helper after each successful node.
- Added focused unit tests for successful checkpoint persistence and lease-loss rejection.

### Not yet completed / not yet verified

- The worker still executes the complete workflow in one BullMQ job; it does not yet resume from `currentNodeId`.
- Stale-run recovery still marks interrupted runs failed; resumable recovery and attempt numbering are not implemented.
- No PGMQ publisher/consumer or Supabase Cron dispatcher has been implemented.
- No Prisma generation, TypeScript check, lint, unit test, integration test, or production build has been executed in this environment. GitHub Actions are intentionally not triggered because the repository has no Actions budget.
- The migration SQL has been committed to the branch only; it has not been applied to any Supabase database.

The checkpoint changes are groundwork, not a completed resumable execution engine. Do not merge this branch or cut over production until the listed checks and the remaining recovery/consumer work are complete.

### Stale-run recovery hardening

- Reworked stale-run recovery to select expired RUNNING rows with `FOR UPDATE SKIP LOCKED`.
- Run state transition and step-ledger reconciliation now execute in the same PostgreSQL transaction.
- Interrupted external action steps become `OUTCOME_UNKNOWN`; interrupted non-action steps become `FAILED`.
- Added focused tests for successful recovery, no stale candidates, and a zero-row transition.
- Recovery still deliberately fails stale runs rather than automatically resuming them. Resumable continuation is not implemented yet.

### Validation status

- Static source review only; no tests, Prisma generation, typecheck, lint, integration suite or build has been executed.
- Do not deploy or merge based on these changes until local/CI validation and recovery race tests pass.
### Second-pass implementation review

A follow-up source review identified an important gap that must be resolved before claiming resumability:

- `currentNodeId` and `executionContext` are currently written by the checkpoint helper, but the BullMQ worker does not read either field when starting a job. It still initializes execution at the trigger node and rebuilds an empty step context from `run.input`.
- Stale-run recovery intentionally transitions abandoned runs to `FAILED`; it does not enqueue a continuation. Therefore checkpoints currently provide an atomic execution record, not automatic resume.
- `WorkflowRunOutbox.runId` is currently unique and represents one initial run intent. A per-node continuation design needs a separate idempotency key/message identity and message type/cursor; simply adding another outbox row per run would violate the current uniqueness constraint.
- The BullMQ publisher was extracted into `src/lib/bullmq-publisher.ts` and given focused adapter tests. Recovery tests now also assert the `FOR UPDATE SKIP LOCKED` row-lock clause.
- The outbox publish-then-ack crash window remains. Provider-neutral interfaces do not make enqueue and acknowledgement atomic; the PGMQ implementation must solve this with a PostgreSQL transaction and a stable message deduplication key.

Consequently, do not describe the current branch as resumable yet. The next implementation unit is the persisted continuation-message contract and schema, followed by a worker that claims and executes exactly one node per message. Only then should recovery re-enqueue safe internal steps; interrupted external actions must remain `OUTCOME_UNKNOWN`.

### Persisted continuation intent (foundation only)

- Added `WorkflowRunContinuation`, with a unique deterministic `dedupeKey`, target `nodeId`, dispatch metadata, and a relation to `WorkflowRun`.
- `persistRunStepCheckpoint` now creates the next-node continuation record in the same PostgreSQL transaction as the successful step ledger update and run cursor/context update.
- If continuation creation fails, the transaction rolls back the checkpoint too; if the lease is lost, no continuation is created.
- Added a focused unit-test assertion for the continuation record and an additive migration under `prisma/migrations/20261202193000_add_workflow_run_continuations/`.
- This is only durable continuation intent. No dispatcher or consumer reads `WorkflowRunContinuation` yet, and the worker still executes full workflows in one BullMQ job. Do not call this resumable or deploy it yet.

Validation remains static review only; the new migration has not been applied and tests/typecheck/build have not been run.

### Third-pass review: continuation lifecycle constraints (2026-12-03)

The current worker's claim and completion behavior was inspected in detail:

- Queue messages currently contain only `runId` and `workflowId`.
- A worker claims a run only through the `QUEUED` → `RUNNING` transition and assigns a new random lease token.
- Workspace concurrency counts rows whose run status is `RUNNING`.
- Every job starts from the trigger node and reconstructs an empty `steps` context from `run.input`; it does not load `currentNodeId` or `executionContext`.
- The current worker finishes the run as `SUCCEEDED` only after its full in-process node loop ends.
- `WorkflowRunStep.attempt` defaults to 1, and the current worker does not explicitly calculate a later attempt number.

These facts mean that adding a continuation dispatcher alone would be unsafe. The worker must first gain a distinct continuation-message path and a transactional claim protocol.

The next worker design must resolve all of the following before implementation:

1. **Run state between nodes:** decide whether a run returns to `QUEUED` between node invocations or remains `RUNNING` with a safely transferred lease. If it returns to `QUEUED`, the checkpoint transaction must atomically persist the cursor/context, create the continuation intent, clear the old lease, and release the active-concurrency slot. A subsequent consumer must reacquire the workspace admission lock and a fresh lease before executing the node.
2. **Message identity:** initial-run messages and continuation messages need distinct, stable IDs. A continuation consumer must verify that the message's continuation row belongs to the run and that its node matches the persisted cursor; stale or duplicate messages must become harmless no-ops.
3. **Continuation lifecycle:** `dispatchedAt` alone does not describe whether a continuation has been claimed or completed. The schema/protocol needs explicit, transactionally maintained claim and completion semantics, including bounded retry and stale-claim recovery.
4. **Queue atomicity:** publishing to BullMQ and then updating PostgreSQL still has a crash window. The target PGMQ adapter should enqueue and update the continuation's dispatch state in the same PostgreSQL transaction, with a stable message identity. Do not describe a BullMQ publish-then-ack dispatcher as atomic.
5. **Step attempts:** retries must allocate the next `WorkflowRunStep.attempt` without violating the unique `(runId, nodeId, attempt)` constraint. The retry policy must distinguish safe internal work from external actions whose delivery outcome is unknown.
6. **Terminal state:** when the selected path has no next node, the final step checkpoint and transition to `SUCCEEDED` should be atomic. A continuation must not be created for a terminal node.
7. **Branch and context fidelity:** each invocation must load the persisted execution context and resolve the next node using the same condition-branch semantics as the existing engine.

The existing graph validator rejects cycles and multiple incoming edges, and supports one condition node with true/false branches. This makes a deterministic per-run/per-step continuation key reasonable for the current graph model, but it does not replace consumer-side validation.

**Implementation decision:** do not add a dispatcher or change the production worker until the run-state transition, continuation lifecycle, and PGMQ transaction boundary are represented in tests. The current BullMQ worker remains the production execution path.

### Fourth-pass implementation: atomic checkpoint state transitions (2026-12-03)

Added opt-in state transitions to `persistRunStepCheckpoint`:

- `yieldRunToQueue` can atomically move a run from `RUNNING` back to `QUEUED`, clear its lease and heartbeat, persist the next cursor/context, and create its continuation intent in the same transaction.
- `completeRun` can atomically move a run to `SUCCEEDED` at a terminal checkpoint, persist its final output, and clear its lease/heartbeat in the same transaction.
- Invalid combinations are rejected before opening a database transaction: a yielded run must have a non-terminal next node and a continuation intent; a completed run must have no next node; a run cannot be yielded and completed together.
- Added focused tests for atomic yield, atomic terminal completion, and rejection of an invalid yield request.

The existing BullMQ worker deliberately does **not** enable either option. It continues its current inline execution path and retains responsibility for its existing final status update. No live behavior changes until the separate one-node consumer is implemented and validated.

The next implementation unit remains the continuation lifecycle: durable claim token/expiry, dispatch/ack state, duplicate-message fencing, and a transaction that reacquires workspace concurrency before changing a queued run back to `RUNNING`. The current continuation table does not yet contain those lifecycle fields, and PGMQ is not connected.


### Fifth-pass implementation: continuation lifecycle and transactional claims (2026-12-03)

- Added explicit continuation states: `PENDING`, `DISPATCHED`, `CLAIMED`, `COMPLETED`, and `FAILED`.
- Added nullable claim token, claim timestamp, and completion timestamp. The token is unique so one lease cannot be assigned to multiple continuation rows.
- Added `claimWorkflowContinuation`. It obtains the workspace advisory lock before row locks (matching the current worker's admission lock order), verifies the run is queued and the workflow is active, checks that the continuation node matches the persisted cursor, enforces workspace concurrency, and atomically transitions the run to `RUNNING` and the continuation to `CLAIMED`.
- Duplicate, stale, mismatched, or already-claimed messages are rejected without acquiring a run lease. A full workspace returns a capacity result without consuming the continuation.
- Extended `persistRunStepCheckpoint` so a caller can complete its claimed continuation in the same transaction as the step checkpoint. A missing or mismatched claim causes the whole checkpoint transaction to roll back.
- Stale-run recovery now marks any still-claimed continuation as `FAILED` in the same transaction that fails the abandoned run; interrupted external action steps remain `OUTCOME_UNKNOWN` and are never replayed.
- Added focused unit tests for successful claims, duplicate-message rejection, concurrency admission, invalid limits, and atomic continuation completion.

#### Remaining lifecycle work and safety limits

- Added `dispatchPendingWorkflowContinuations`. It selects bounded batches with `FOR UPDATE SKIP LOCKED`, calls `pgmq.send`, and changes each row from `PENDING` to `DISPATCHED` in the same PostgreSQL transaction. If enqueue or acknowledgement fails, the transaction rolls both back. The queue must already exist as `workflow_continuations`.
- No consumer invokes the claim helper yet; the active worker still does not read PGMQ messages.
- The active BullMQ worker still processes complete workflows inline. It does not send a continuation ID, restore `currentNodeId` / `executionContext`, or complete continuation rows.
- BullMQ publication and PostgreSQL state changes are not atomic. The eventual PGMQ adapter must enqueue and transition dispatch state in one PostgreSQL transaction. A BullMQ adapter, if used temporarily, must use stable continuation IDs and rely on the database claim as the final duplicate fence.
- A claimed continuation is not automatically reclaimed after a crash. The existing stale-run recovery still fails the run and preserves `OUTCOME_UNKNOWN` for interrupted external actions. Automatic resumption is intentionally deferred until worker heartbeat, claim renewal, safe internal-step retry, and external-action idempotency rules are implemented together.
- The new migration and unit tests have not been executed against PostgreSQL or the project toolchain. Do not apply the migration to production, deploy, merge, or remove Railway/Redis resources based on this work.


#### PGMQ compatibility notes checked against current Supabase documentation

- PGMQ's `read` operation hides a message for a visibility timeout; if it is not deleted or archived before that timeout expires, it becomes visible again. The database claim token therefore remains the final execution fence; queue delivery semantics alone do not make external side effects exactly-once.
- Supabase documents `pgmq.send(queue_name, msg, delay)`, `pgmq.read(queue_name, vt, qty)`, and explicit `delete` / `archive` operations. The dispatcher should enqueue and update the continuation row in the same PostgreSQL transaction; the consumer should acknowledge only after its database checkpoint commits.
- Supabase's 2025 changelog documented a potential `delay` parameter behavior change between PGMQ 1.4.4 and 1.5.1. The target project currently has no PGMQ extension installed, so the exact version installed when the extension is enabled must be inspected before relying on delayed messages. Until then, do not build capacity retry around the `delay` argument.
- The extension and queue have not been enabled or created in the live Supabase project. No database changes were made as part of this implementation pass.
- The PGMQ dispatcher and its unit tests are source-only at this point. They have not been run against a PostgreSQL instance with PGMQ installed.


### Sixth-pass implementation: one-node PGMQ execution path (2026-12-03)

- Added `createInitialWorkflowExecutionState` and applied it to manual runs, signed webhook runs, and scheduled runs. When `RUNLATTICE_EXECUTION_PROVIDER=pgmq` is explicitly set in the Web environment, new runs persist the trigger node as `currentNodeId`, persist the original input plus an empty step-result map as `executionContext`, and create the first `PENDING` continuation in the same run-creation transaction. Legacy BullMQ mode remains unchanged.
- Added `executeWorkflowContinuation`. It claims one continuation, loads the persisted workflow/run state, validates the saved graph, executes only the claimed node, evaluates condition nodes using the persisted context, and writes the result plus the next cursor atomically. Non-terminal nodes yield the run back to `QUEUED` and create the next continuation. Terminal nodes complete the run.
- The executor refuses to start when the persisted context is missing or malformed. It does not silently restart from the trigger or reconstruct an empty context. If a queued continuation is delivered after its workflow has been paused or detached from a workspace, the run is cancelled and the continuation is marked terminal rather than left in a poison-message loop.
- Added a PGMQ batch consumer using `pgmq.read` with a 120-second visibility timeout and explicit `pgmq.delete` acknowledgement. It acknowledges only terminal results or missing continuation IDs. Capacity deferrals and in-flight duplicate claims remain unacknowledged for later visibility/redelivery.
- The worker now supports an opt-in `RUNLATTICE_EXECUTION_PROVIDER=pgmq` mode. In that mode it does not start the legacy BullMQ workflow-run worker or dispatch the legacy run outbox; it keeps the BullMQ schedule worker and Redis service because schedule processing still depends on them. The legacy BullMQ run handler refuses to execute any run with a persisted cursor/context, preventing it from replaying a PGMQ-managed run if the provider flag is rolled back.
- PGMQ mode performs a startup safety check: the queue must already exist, there must be no legacy RUNNING runs, and every QUEUED run must have a matching PENDING or DISPATCHED continuation. If any check fails, the worker exits instead of silently stranding runs. It repeats the queued-run integrity check during polling so Web/Worker flag drift after startup pauses consumption rather than silently losing runs.
- When PGMQ dispatches a continuation, it also marks the corresponding legacy run outbox event delivered in the same PostgreSQL transaction, preventing a later BullMQ-mode restart from dispatching that run a second time.
- The consumer currently polls one message at a time every two seconds. Workspace concurrency is still enforced by the transactional claim helper. The 120-second PGMQ visibility timeout is longer than the current 15-second integration action timeouts; if action limits change, revisit the timeout and heartbeat policy together.
- If an external action succeeds but its checkpoint cannot be committed, the executor records the step as `OUTCOME_UNKNOWN` and fails the run rather than retrying the side effect. Terminal continuation transitions clear the lease token and record `completedAt`.

#### Not yet validated or activated

- Unit tests were added for initial state seeding, one-node execution, terminal completion, capacity deferral, missing context refusal, unknown external outcomes, PGMQ acknowledgement, and redelivery behavior. They have not been executed.
- TypeScript, ESLint, Prisma Client generation, Prisma migration validation, PostgreSQL integration tests, and build have not been run.
- The live Supabase project has not had PGMQ enabled and no queue has been created. The new Prisma migrations have not been applied.
- Do not set `RUNLATTICE_EXECUTION_PROVIDER=pgmq` yet. The feature flag must be set consistently in Web and Worker; activation requires applying the migrations, enabling PGMQ and creating its queue, explicitly backfilling/reconciling existing queued runs, and completing a tested cutover/rollback window. If only one service is switched, new runs may remain queued without a consumer or the legacy worker will deliberately refuse to replay checkpointed state.
- Redis and BullMQ remain required for scheduled triggers in this phase. This is not yet the final all-in-one infrastructure migration.


### Seventh-pass hardening: rollback and worker restart safety (2026-12-03)

- Fixed a transaction rollback gap in `persistRunStepCheckpoint`: if the step ledger update succeeds but the run cursor/lease update affects zero rows, the helper now throws so PostgreSQL rolls back the step update as well. Returning `false` at that point would have committed a successful step without advancing the run.
- Hardened continuation claims for workflows deactivated before dispatch: the queued run is now cancelled and the dispatched continuation is marked failed in the same transaction.
- Hardened stale cursor handling: an obsolete continuation is marked failed; the run is preserved if another pending/dispatched continuation matches the current cursor, otherwise the stranded queued run is failed with a diagnostic.
- Hardened PGMQ worker startup: it now distinguishes a legacy RUNNING run from a PGMQ-owned run by requiring a CLAIMED continuation whose claim token matches the run lease token. A worker restart no longer rejects a valid in-flight PGMQ lease merely because the run is RUNNING.
- Added focused tests for checkpoint rollback and inactive/stale continuation reconciliation.

These are source changes only. They have not been typechecked or tested against PostgreSQL. PGMQ remains disabled in production, and no Supabase schema or Railway service was changed.

- The continuation claim now locks both the run row and its workflow row after taking the workspace advisory lock. This prevents a concurrent workflow pause/deactivation from racing past the active-state check during admission.


### Eighth-pass hardening: stale runs without heartbeat timestamps (2026-12-03)

- Stale-run recovery now uses `COALESCE(heartbeatAt, startedAt, createdAt)` to identify abandoned RUNNING records. This prevents legacy or partially written records with a null heartbeat from remaining RUNNING indefinitely.
- The matching Prisma update is constrained to the same fallback ordering: first stale heartbeat, then null heartbeat with stale `startedAt`, then null heartbeat and null `startedAt` with stale `createdAt`.
- Added a focused unit test for the legacy null-heartbeat path and assertions for the fallback query and update predicate.
- This remains a source-only change. The tests have not been executed, and no production database was modified.


### Ninth-pass review: continuation schema/migration alignment (2026-12-03)

- A source review found that `prisma/schema.prisma` and the original `20261202193000_add_workflow_run_continuations` migration were inconsistent. The Prisma model declared the continuation status enum, claim token, claim timestamp, and completion timestamp, but the original SQL migration created none of them.
- Added the follow-up migration `20261203120000_complete_workflow_continuation_state` to create the PostgreSQL enum, add the four missing columns, and add the unique claim-token index plus the status/createdAt index.
- This closes a concrete schema mismatch in the branch; it does not prove that the migration chain applies cleanly. Prisma migration validation and a fresh PostgreSQL migration replay are still required before any database is changed.
- No Supabase migration was applied, no PGMQ extension/queue was enabled, and no Railway service or production setting was changed.


### Tenth-pass review: external write response parsing (2026-12-03)

- Reviewed the PGMQ executor's external-action outcome classification against the worker's actual integrations.
- Found that Slack message posting, Google Sheets append, and successful HTTP writes with a configured response path could receive a successful HTTP response and then fail while parsing/validating the response. Those exceptions were previously classified as ordinary failures, even though the external side effect may already have occurred.
- Updated those post-success parsing paths to raise `ActionOutcomeUnknownError`. The PGMQ executor therefore records `OUTCOME_UNKNOWN` and does not automatically retry the external write. Slack's explicit API-level rejection remains a normal failure rather than an unknown outcome.
- This is source-level hardening only. Tests and typecheck have not been run; no production worker or database was changed.


### Eleventh-pass review: verify pre-step failure persistence (2026-12-03)

- Reviewed the shared workspace concurrency lock used by legacy and PGMQ workers; both acquire the same PostgreSQL transaction-scoped advisory lock before checking the workspace concurrency ceiling.
- Reviewed duplicate PGMQ delivery: the database continuation state and run lease fence concurrent claims; a duplicate message remains unacknowledged while another worker owns the claim and can be acknowledged after a terminal state is observed.
- Found that the continuation executor's pre-step failure path ignored the affected-row counts when transitioning the run and claimed continuation to FAILED. It could therefore return a failed result without proving that the terminal state had been persisted.
- The executor now checks both updates and throws if either transition affects anything other than one row. The consumer consequently leaves the queue message unacknowledged on this persistence failure. Added a focused regression test for the run-update failure case.
- The review remains source-level. Real concurrent PostgreSQL/PGMQ tests, migration replay, typecheck, lint and the test suite have not been run.


### Twelfth-pass review: verify terminal claim cleanup (2026-12-03)

- Continued the continuation lifecycle review across dispatch, claim, execution, checkpoint, acknowledgement and stale recovery.
- Found that claim-time terminal cleanup paths (inactive workflow, missing execution cursor, obsolete continuation, and stranded queued run) did not verify affected-row counts. A message could be treated as skipped even if the corresponding run/continuation transition had not been persisted.
- Added affected-row checks to these terminal transitions. Any mismatch now throws inside the claim transaction, rolling back partial cleanup; the consumer therefore does not acknowledge the message as a completed result.
- Added a regression test for an inactive-workflow cleanup where the run update affects zero rows.
- Remaining lifecycle validation requires real PostgreSQL concurrency tests and PGMQ integration tests. Unit tests, Prisma migration replay, typecheck and lint have not been executed in this environment.


## Twelfth-pass hardening: detached workflow continuations (2026-12-03)

The continuation claim lookup now distinguishes a missing continuation from an existing continuation whose workflow has no workspace association. The latter is finalized atomically: the queued run becomes CANCELLED and the dispatched continuation becomes FAILED, with affected-row checks. A run-scoped advisory lock is used for this detached state because no workspace lock key is available. The executor's early detached/inactive path now applies the same affected-row checks and clears run lease/heartbeat fields. Added a regression test for an active workflow with a null organization association.

This is source-level implementation only. Tests have not been executed; no database migration, PGMQ activation, Railway change, deployment, or main-branch change was performed.


### Thirteenth-pass hardening: malformed PGMQ payload retention (2026-12-03)

- Malformed queue payloads are now archived with PGMQ instead of being permanently deleted. This preserves evidence for diagnosis while removing invalid messages from the active queue.
- Execution exceptions remain unacknowledged. They are not blindly archived after an arbitrary delivery count because the worker may have failed during persistence or after an external side effect; stale-run recovery and the continuation claim fence must determine the durable outcome before a message can be acknowledged.
- Consumer logs now include the continuation ID for execution failures without logging message contents or credentials.
- Added a unit test asserting malformed payload archival.
- No tests were executed and no PGMQ extension, queue, database, Railway service, or deployment was changed.


### Fourteenth-pass review: repeated PGMQ delivery diagnostics (2026-12-03)

- Confirmed that the worker runs stale-run recovery at startup and every 60 seconds, using a five-minute heartbeat threshold. A claimed continuation abandoned by a crashed worker is therefore reconciled to a terminal FAILED state; its message can be acknowledged on a later delivery after that durable state is observed.
- A failure before a continuation claim is acquired (for example, a transient database failure during lookup or plan resolution) cannot safely be converted to FAILED based only on queue delivery count. The consumer now reads PGMQ's `read_ct` and emits a warning from the fifth delivery onward, including only the continuation ID and delivery count. It deliberately leaves the message unacknowledged and does not archive or discard a valid continuation automatically.
- Confirmed that the dispatcher's INNER JOIN to WorkflowRun is consistent with the schema's cascading foreign key: deleting a run also deletes its continuation rows. A workflow detached from its workspace remains addressable and is terminalized by the claim/executor cleanup paths.
- Added a regression test that repeated delivery raises a diagnostic but does not acknowledge a continuation after an execution/persistence exception.
- This is source-only hardening. The test, PostgreSQL/PGMQ integration, migration replay, typecheck and lint have not been run. No PGMQ extension, queue, Supabase schema, Railway service, production flag or deployment was changed.


### Fifteenth-pass fix: select PGMQ delivery count (2026-12-03)

- Corrected the consumer's `pgmq.read` projection to include `read_ct`. The previous pass had added repeated-delivery diagnostics that referenced this field, but the SQL selected only `msg_id` and `message`, leaving the runtime count undefined and preventing the warning threshold from activating.
- Added a regression assertion that the queue read query explicitly selects `read_ct`, alongside the existing test that verifies the warning and non-acknowledgement behavior.
- Reviewed the two-second polling loop: each worker process has a `pgmqPollRunning` guard that prevents overlapping polls in that process. The interval is retained for now; changing it without measured queue latency and database-load data would be guesswork. The eventual Edge Function/Cron architecture must not reproduce this as a two-second scheduled invocation.
- Source-only change. Tests, typecheck, lint and PostgreSQL/PGMQ integration remain unexecuted. No production settings, Supabase schema, PGMQ extension, Railway services, or deployment were changed.



### Sixteenth-pass review: multi-worker queue and workspace concurrency (2026-12-03)

- Reviewed the PGMQ dispatch, read/visibility, claim, execution, and stale-recovery paths for multiple Worker replicas.
- The dispatcher selects eligible continuation rows with `FOR UPDATE OF c SKIP LOCKED`, sends the PGMQ message, and marks the continuation DISPATCHED in the same PostgreSQL transaction. Concurrent dispatchers therefore skip rows already locked by another dispatcher; the queue send and state transition commit or roll back together.
- Each consumer reads a bounded batch through `pgmq.read`; PGMQ visibility prevents the same message from being immediately returned to another consumer. If visibility expires while an execution is still in flight, the database claim state and matching run/continuation lease token remain the final duplicate-execution fence.
- PGMQ claim admission takes the same workspace-scoped advisory transaction lock as the legacy BullMQ worker, then locks the run and workflow rows before checking the continuation and workspace concurrency count. This serializes admissions across PGMQ replicas and across the legacy/PGMQ paths during a controlled transition.
- Stale-run recovery uses row locking with `FOR UPDATE SKIP LOCKED`; it cannot recover a run while a claim transaction still holds its run-row lock. A recovered run and its claimed continuation are terminalized in one transaction.
- Added explicit unit assertions for the dispatcher's `SKIP LOCKED` selection and the claim helper's workspace advisory lock plus run/workflow row lock ordering.
- These unit assertions verify the intended SQL is issued, not real inter-process scheduling. A multi-Worker PostgreSQL/PGMQ integration test is still required to prove lock behavior, PGMQ visibility, crash recovery, and workspace limits under concurrent load. No tests were executed in this environment.
- No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.



### Seventeenth-pass hardening: drain PGMQ work on Worker shutdown (2026-12-03)

- The Worker shutdown handler previously cleared the PGMQ polling interval and immediately disconnected Prisma, but did not wait for a poll or the startup PGMQ dispatch/consume sequence that had already begun.
- A signal during an active node could therefore close the database connection while the continuation executor was still persisting its result. The durable lease/recovery behavior prevented automatic external-action replay, but this was not a graceful drain.
- The Worker now tracks the in-flight PGMQ poll task and the startup readiness task. Shutdown sets a stopping flag, clears the timer, waits for both tracked tasks to settle, and only then closes the remaining workers and disconnects Prisma.
- The existing per-process poll guard remains in place; no poll starts after shutdown has begun.
- This is a source-level lifecycle fix. The Worker has no dedicated process-shutdown integration test in this repository, and tests/typecheck/lint have not been run. A controlled SIGTERM test with a deliberately delayed node and PostgreSQL/PGMQ is still required.
- No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.



### Eighteenth-pass hardening: PGMQ execution heartbeat (2026-12-03)

- The legacy BullMQ execution path refreshes `WorkflowRun.heartbeatAt` every 20 seconds, but the one-node PGMQ executor previously only initialized the heartbeat at claim time.
- A PGMQ node that remained active beyond the five-minute stale-run threshold could therefore be mistaken for an abandoned run while its external action was still in progress.
- Added a transaction-scoped heartbeat helper. It updates `heartbeatAt` only when the run is still RUNNING under the same `leaseToken`, then verifies that the corresponding continuation remains CLAIMED under the matching `claimToken`. If the continuation claim no longer matches, the transaction throws and rolls back the heartbeat update.
- The PGMQ executor now refreshes this heartbeat every 20 seconds while processing a claimed node, prevents overlapping heartbeat transactions, logs lease loss/refresh failures without exposing payloads, and clears the timer when node execution exits.
- Added unit coverage for a valid matching lease/claim, a lost run lease, and a continuation claim mismatch.
- This closes the missing PGMQ heartbeat path at source level. Tests, typecheck, lint, and a long-running PostgreSQL/PGMQ integration test have not been executed in this environment.
- No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.


### Nineteenth-pass review: PGMQ acknowledgement contract (2026-12-03)

- Reviewed the consumer's terminal-state handling and the PGMQ acknowledgement helpers. A completed/failed continuation is acknowledged only when `pgmq.delete` returns exactly `true`; malformed payloads are archived only when `pgmq.archive` returns exactly `true`. A false result throws, so the batch does not report the message as acknowledged.
- Found that two consumer unit-test mocks had the return fields reversed: the successful execution test supplied `archived: true` for `pgmq.delete`, while the malformed-payload test supplied `deleted: true` for `pgmq.archive`. Corrected both mocks to match the actual PGMQ function contracts.
- Added regression tests proving that a false delete/archive result is surfaced as an error rather than counted as an acknowledgement.
- Crash-window review: after a committed checkpoint, the current continuation is COMPLETED and the next continuation is PENDING; a redelivered old message cannot execute the node again and is acknowledged after terminal state is observed. If the checkpoint did not commit, the run/step remains eligible for stale recovery; an interrupted external action is marked OUTCOME_UNKNOWN and is not automatically replayed. A second delivery while the first worker still owns a CLAIMED continuation remains unacknowledged.
- This remains source-level review. The tests, typecheck, lint, migration replay, and real PostgreSQL/PGMQ crash/concurrency tests have not been executed. No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.


### Twentieth-pass hardening: release stale claims before step creation (2026-12-03)

- Reviewed the failure window after a PGMQ continuation is claimed but before its step-ledger row is created. A transient database failure during the subsequent run load could previously leave the run RUNNING until stale recovery failed it, even though no workflow node or external action had started.
- Stale recovery now distinguishes a matching PGMQ claim with no RUNNING step ledger from an execution that may have started. It verifies the run lease token matches the continuation claim token and that the persisted cursor matches the continuation node.
- When all checks match and no RUNNING step exists, recovery atomically returns the run to QUEUED and the continuation to DISPATCHED, clears both lease tokens and the claim timestamp, and retains a diagnostic note. The existing queue message remains unacknowledged and can be redelivered; no new queue message is required.
- Any stale run with a RUNNING step, mismatched claim/cursor, or no matching PGMQ continuation still follows the fail-closed recovery path. Interrupted action steps remain OUTCOME_UNKNOWN and are never automatically replayed.
- Added a regression test for safe pre-step release. Updated existing recovery test mocks for the additional run/continuation/step lookups.
- Source-only change. Tests, typecheck, lint, migration replay, and real PostgreSQL/PGMQ crash tests have not been executed. No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.


### Twenty-first-pass review: redelivery after pre-step recovery (2026-12-03)

- Verified that PGMQ dispatch publishes only PENDING continuations. A safely released continuation is restored to DISPATCHED, so the dispatcher does not create a second queue message for it.
- The original PGMQ message remains unacknowledged when execution fails before the step ledger is created. After its visibility timeout expires, it can be delivered again; the database claim token and cursor checks fence the old Worker from creating a step after recovery has released its lease.
- Confirmed the stale-recovery interval is 60 seconds and the PGMQ visibility timeout is 120 seconds. Recovery waits for the five-minute stale heartbeat threshold, so the existing message should have become eligible for redelivery before the claim is released. This timing is source-level configuration review, not a live PGMQ timing test.
- Corrected the Worker recovery log: it no longer claims every recovered run was marked FAILED, because pre-step PGMQ claims can now be safely returned to QUEUED.
- No new queue message is sent during this recovery path, avoiding duplicate dispatch. Real queue visibility/redelivery and concurrent Worker behavior still require PostgreSQL/PGMQ integration tests.
- No tests, typecheck, lint, migration replay, deployment, production configuration, Supabase schema, PGMQ activation, Railway service, or main-branch change was performed.


### Twenty-second-pass review: multi-step stale recovery boundaries (2026-12-03)

- Reviewed stale recovery against the workflow-step ledger schema and the one-node PGMQ executor. Safe pre-step release is based on the absence of any RUNNING step for the run, not the absence of step history. Earlier SUCCEEDED steps therefore do not prevent release of a matching current claim when no current step ledger has been created.
- When a RUNNING step exists, the run remains on the fail-closed path. Only RUNNING action steps are changed to OUTCOME_UNKNOWN; RUNNING non-action steps become FAILED. Previously completed steps are excluded from both updates because both updates filter by status RUNNING.
- Added regression coverage for a run with completed historical steps and a current pre-step claim, and for a run with completed historical actions plus a currently interrupted action. The tests also assert that the recovery queries only RUNNING step rows.
- During this pass, corrected two stale-recovery test expectations to match the implementation's actual query order: no-candidate recovery returns before reading run/step state, while a candidate whose conditional run transition affects zero rows has already performed the initial state lookups.
- These are source-level test changes; tests, typecheck, lint, migration replay, and real PostgreSQL/PGMQ crash tests have not been executed. No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.


### Twenty-third-pass review: external-action ambiguity classification (2026-12-03)

- Traced the PGMQ executor's failure path from step-ledger creation through external action invocation, result parsing, checkpoint persistence, and atomic failure recording.
- The executor marks a step OUTCOME_UNKNOWN when the action adapter explicitly classifies an ambiguous outcome, or when the action returned successfully but a later persistence/checkpoint operation failed. A definite adapter rejection remains FAILED.
- Reviewed the Worker adapters for Discord, Slack, Gmail, Google Sheets append, and outbound HTTPS. Network timeouts/interrupted requests and successful writes with unreadable or invalid response data are explicitly classified as ambiguous. HTTP destination validation/DNS failures occur before the request is sent and remain ordinary failures; outbound request/response transport interruptions are classified by the safe HTTPS client as ambiguous.
- The failure transaction updates the RUNNING step, run lease, and claimed continuation together, checking each affected-row count. If the lease or continuation changed, the transaction throws and rolls back rather than persisting a partial failure state.
- No production code change was needed in this pass. This is a source-level review only; tests, typecheck, lint, and provider-level fault-injection tests have not been executed. No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.


### Twenty-fourth-pass review: continuation claim race conditions (2026-12-03)

- Rechecked the lock order across PGMQ claim, legacy BullMQ admission, dispatcher, and stale recovery. PGMQ and legacy admission serialize on the same workspace advisory-lock key before checking the workspace RUNNING count. PGMQ then locks the run/workflow rows and continuation row; dispatcher locks continuation rows with SKIP LOCKED and does not wait on run-row locks; stale recovery locks run rows with SKIP LOCKED before reconciling claimed continuations. No lock-order cycle was identified in the reviewed paths.
- The claim transaction re-reads and locks the run/workflow after taking the advisory lock, then compares the locked workspace ID with the initial reference. If a workflow moved between the initial lookup and lock acquisition, the stale workspace reference is rejected before any run or continuation state update.
- The run lease and continuation claim are committed in one transaction. If the conditional continuation update affects zero rows after the run update succeeded, the callback throws and PostgreSQL rolls back the run lease update.
- Added regression tests for workspace reassignment during claim and for rollback when the continuation claim update misses its row.
- Unit mocks cannot prove real lock scheduling or transaction rollback behavior. A PostgreSQL integration test with two concurrent claim transactions, a concurrent legacy admission, and dispatcher/recovery contention remains required. Tests, typecheck, lint, and database integration tests have not been executed.
- No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, or main-branch files were changed.


## Twenty-fourth-pass review: dispatcher and worker concurrency (2026-12-03)

Reviewed the PGMQ dispatcher, continuation claim transaction, legacy BullMQ admission path, consumer acknowledgement behavior, stale recovery, and Prisma continuation/step schema.

- The PGMQ dispatcher selects only PENDING continuations whose run is QUEUED and whose node matches the persisted cursor. It locks continuation rows with FOR UPDATE OF c SKIP LOCKED, so concurrent dispatchers do not publish the same row concurrently.
- pgmq.send and the PENDING-to-DISPATCHED transition execute inside the same PostgreSQL transaction. A failure rolls back both queue publication and state transition.
- PGMQ claims and legacy BullMQ admissions use the same transaction-scoped workspace advisory-lock key derived from organizationId. Both count RUNNING runs only after acquiring that lock, preserving the workspace concurrency ceiling when the workflow remains in the same workspace during admission.
- PGMQ additionally locks the run and workflow rows before locking the continuation row, then fences the claim with the QUEUED run state, persisted cursor, DISPATCHED continuation state, and matching lease/claim token.
- Capacity deferrals and non-terminal duplicate deliveries remain unacknowledged. Terminal outcomes are acknowledged only after the database reports the corresponding terminal state; malformed payloads are archived for inspection.
- Stale recovery uses row locking with SKIP LOCKED. It releases a claim only when the matching lease/cursor exists and no RUNNING step ledger was created; otherwise it fails closed and never automatically replays an uncertain external action.

No source change was made in this pass because the reviewed stable-workspace admission paths already share the same advisory lock and state fences. This was a source-level review only: unit tests, multi-process PostgreSQL contention tests, PGMQ visibility/redelivery integration tests, and live cutover tests have not been run. Workflow reassignment during admission remains a case requiring dedicated integration coverage before enabling the PGMQ provider in production.


## Twenty-fifth-pass hardening: resolve concurrency from the locked subscription (2026-12-03)

The PGMQ executor previously read the subscription and calculated the concurrency limit before entering the workspace-locked continuation claim transaction. A concurrent downgrade between that read and the claim could therefore admit work using the previous, higher plan limit.

- Removed the pre-transaction subscription read from the PGMQ executor.
- The claim transaction now acquires the workspace advisory lock, locks the run/workflow rows, reads the current billing subscription, resolves the entitled plan, and calculates the concurrency ceiling before counting RUNNING runs and changing the run/continuation state.
- The limit is now derived from the same transactional admission point used by the legacy BullMQ worker, rather than supplied as a potentially stale caller value.
- Added a regression test for a workspace on the Free entitlement at its single-run concurrency ceiling; the continuation remains unclaimed and returns capacity.
- The monthly run quota path already reads the subscription after acquiring the same workspace advisory lock. No changes were made to monthly quota counting in this pass.

This closes the stale-plan read window for PGMQ concurrency admission at the transaction's subscription read. It does not retroactively stop already RUNNING executions after a downgrade; those executions are allowed to finish, while new admissions use the current entitlement. Unit tests and PostgreSQL concurrency/downgrade integration tests have not been executed.


## Twenty-sixth-pass review: monthly run quota admission (2026-12-03)

Reviewed the manual run route, signed webhook route, scheduled-run worker path, shared quota helper, and entitlement usage query.

- Manual runs, signed webhook deliveries, and scheduled runs all create WorkflowRun records through createQuotaBoundWorkflowRun. The webhook delivery deduplication insert is inside the same transaction callback as run creation, so a quota rejection does not consume the delivery ID.
- The quota helper serializes admissions by workspace with a transaction-scoped PostgreSQL advisory lock, reads the current subscription after acquiring that lock, counts the workspace's runs, and creates the run in the same transaction. This prevents concurrent requests from consuming the same final monthly slot.
- Monthly usage is defined as a UTC calendar month, not the Stripe subscription renewal window. The entitlement display and admission check now use the same half-open interval [month start, next month start), excluding future-dated records and avoiding boundary ambiguity.
- Fixed a month-rollover race: the quota clock and period bounds are now resolved after acquiring the workspace lock. A request waiting across UTC midnight on the first day of a month is evaluated against the new month.
- Added tests for UTC offset handling, month boundaries, and leap-year February.
- Scheduled-run quota exhaustion is logged and skipped; manual and webhook requests return HTTP 402 with usage/limit details. Duplicate webhook delivery IDs remain HTTP 409.

The three known creation paths are covered by the shared admission helper. This was a source-level audit; the tests have been added but not executed, and no PostgreSQL concurrency test or typecheck/lint/build has been run. No production flags, Supabase schema, PGMQ extension/queue, Railway services, deployments, Actions, or main-branch files were changed.

- The integration suite also inserts WorkflowRun rows directly as worker fixtures; these are test setup records, not application admission paths. The current integration suite does not yet prove the quota helper's PostgreSQL lock behavior under concurrent requests. Add a dedicated database-backed quota race test before production acceptance.


## Twenty-seventh-pass review: plan entitlement enforcement (2026-12-03)

Reviewed the complete Free/Pro/Teams/Business entitlement matrix and the server-side enforcement paths for active workflows, members, integrations, AI usage, execution history, and concurrent runs.

- Active workflow limits are enforced on the DRAFT/PAUSED-to-ACTIVE transition in the workspace PATCH route. Admission is serialized by the workspace advisory lock, the current subscription is read inside the transaction, and the active-workflow count is checked before the update. Creating additional DRAFT workflows is intentionally not capped; the commercial limit is explicitly active workflows.
- Member limits are delegated to Better Auth's organization plugin through membershipLimit, which resolves the current subscription and returns the plan's member ceiling. This covers the organization membership/invitation flow rather than relying on a client-side check.
- Integration limits are enforced in the direct connection POST route and independently in both Google and Slack OAuth callbacks. The three creation paths use the workspace advisory lock, count existing connections, and only create a new connection when below the current plan limit. Reconnecting an existing provider/account updates its credentials and does not consume another slot.
- Platform-funded AI planning reserves request count, model credits, and estimated tokens with a conditional atomic update before contacting the provider. The plan's aiRequests field is the included monthly credit budget (the UI labels it “Créditos de IA”); the global AI_MONTHLY_REQUEST_LIMIT is a separate deployment-wide request ceiling. Token and credit reservations are reconciled after successful provider responses.
- BYOK requests are deliberately recorded as BYOK events with zero RunLattice credits and are not charged against the included platform AI credit/token counters; the user supplies and pays for their provider key. The endpoint still applies the AI request rate limiter.
- History limits are enforced as visibility windows in run-history queries, not as deletion/retention guarantees. Concurrent-run limits are enforced at worker admission, using the current entitled plan under the workspace lock.
- Expanded the billing-core test to assert the complete eight-field entitlement matrix for all four plans, rather than only checking selected monthly run and AI credit values.

No missing server-side bypass was identified in the reviewed application creation/admission paths. Remaining validation gaps: run the unit/type/lint/build suite; add PostgreSQL-backed concurrent tests for workflow activation and integration creation; verify Better Auth's membership-limit behavior against the installed package version; and add AI usage integration coverage for concurrent reservations, BYOK telemetry, and provider token overages. This was a source-level audit, not a runtime verification. No deployment, production configuration, database migration, Railway/Supabase change, GitHub Actions run, or main-branch change was made.


## Twenty-eighth-pass hardening: Stripe webhook idempotency and event ordering (2026-12-03)

Reviewed the Stripe webhook route, subscription synchronization, entitlement resolution, Prisma billing models, and existing webhook/subscription integration tests.

- Added a database-backed processing lease to StripeEvent. The webhook claims an unprocessed event with a unique random token and a 120-second expiry before running its handler. Only the matching token can mark the event processed or release its lease.
- Concurrent deliveries of the same event can no longer both pass a read-before-write idempotency check. A delivery that finds an active claim receives HTTP 409 so Stripe retries; a completed event receives the existing duplicate acknowledgement.
- Failed handlers release only their own claim token. This avoids clearing a newer worker's lease after an expiry/reclaim race. If the process crashes, the lease expires and a later Stripe retry can claim the event.
- Added Stripe's event creation timestamp to StripeEvent and BillingSubscription. Subscription synchronization takes a per-workspace PostgreSQL advisory transaction lock and ignores an event older than the last committed Stripe subscription event. This prevents out-of-order deliveries from rolling the stored subscription state backwards.
- invoice.payment_failed no longer directly overwrites the local subscription status with past_due. It retrieves the current Stripe subscription and routes it through the same timestamp-fenced synchronizer, so an old failed-invoice event cannot blindly revoke a more recent paid state.
- Preserved the explicit configured-Price-ID mapping as the only source of paid plan entitlements; metadata alone cannot grant a plan.
- Added integration coverage for concurrent duplicate webhook delivery and out-of-order subscription events.
- Added additive migration 20261203140000_harden_stripe_event_processing. It has been committed to the migration branch only and has not been applied to Supabase.

Important remaining limitations: the event lease is time-bounded and currently set to 120 seconds; the Stripe SDK timeout is 15 seconds with bounded retries, but a production fault-injection test should verify lease expiry/reclaim behavior. The timestamp fence compares Stripe's second-resolution event.created value; events for the same subscription created in the same second are not totally ordered by this field. Webhook event handlers must remain idempotent if a process crashes after applying the subscription update but before marking StripeEvent processed. Integration tests, Prisma generation, typecheck, lint, and build have not been executed. No production config, Supabase database, Railway service, deployment, GitHub Actions, or main-branch file was changed.


## Twenty-ninth-pass hardening: checkout, customer mapping, and trial lifecycle (2026-12-03)

Reviewed the authenticated billing route, workspace role checks, Stripe customer/checkout/portal operations, subscription webhook synchronization, plan-price mapping, and billing schema.

- Checkout remains restricted to an authenticated workspace owner/admin. The requested workspace is taken from the verified session membership, never from a client-supplied organization ID.
- Added a workspace-scoped PostgreSQL advisory lock around checkout reservation. A durable checkout request ID is committed before the Stripe Checkout API call and is used as the Stripe idempotency key. Concurrent requests cannot create separate sessions; a fresh reservation returns a conflict, and a stale reservation retries with the same idempotency key so a crash after Stripe creates the session does not create another subscription session.
- A still-open checkout session for the same price is reused. A still-open session for a different price is not silently replaced; the user must finish or cancel it first. Expired sessions rotate to a new request ID.
- Checkout session ID, selected Price ID, expiry, request ID, and request timestamp are persisted on BillingCustomer. The additive migration is 20261203150000_harden_checkout_reservations.
- Subscription lifecycle webhooks retrieve the current Stripe subscription resource before synchronizing it, rather than trusting an older event snapshot. The event timestamp fence still prevents older event deliveries from replacing newer committed state.
- Stripe customer-to-workspace association is now immutable in the subscription synchronizer. A Stripe customer already mapped to another workspace, or a workspace already mapped to another Stripe customer, is rejected instead of silently reassigning the billing identity.
- Checkout completion also validates both directions of the customer/workspace mapping before syncing a subscription. A completed checkout clears the matching pending session fields.
- Trial eligibility is now tracked once per workspace. The first actual trialing subscription records trialUsedAt; subsequent checkout sessions omit the 14-day trial. Abandoned checkout sessions do not consume the trial.
- The customer portal is created only for the Stripe customer already associated with the authenticated workspace. Portal permissions and allowed plan changes remain configured in Stripe Dashboard and require a separate live configuration audit.
- Added an integration test asserting that the first trialing subscription marks the workspace's trial as used.

Remaining limitations and validation:
- No automated route-level test currently exercises concurrent checkout HTTP requests or Stripe idempotency replay. Those need an isolated Stripe test-mode integration run.
- A checkout reservation can remain in progress for up to 120 seconds after a process crash; a retry then reuses the same Stripe idempotency key.
- Existing production records need a backfill/review for any prior trial usage before the new trialUsedAt field is applied; this migration is additive and does not infer historical trials.
- Stripe Billing Portal product/price switching, cancellation timing, proration, and tax behavior are configured in the Stripe Dashboard and cannot be proven from repository source alone.
- No tests, Prisma generation, typecheck, lint, or build have been run. The migration is committed to the branch only; it has not been applied to Supabase. No deployment, production configuration, Railway, GitHub Actions, or main changes were made.


### Thirtieth-pass review: plan downgrade and cancellation enforcement (2026-12-03)

- Reviewed Stripe subscription state resolution and the application paths affected by a downgrade or cancellation.
- A subscription with `cancel_at_period_end` remains entitled to its paid plan while Stripe reports it active and its current period end is still in the future. Once Stripe reports a terminal status or the stored period end has elapsed, `resolveEntitledPlan` resolves the workspace to Free. A `past_due` subscription retains its current plan only until the stored period end; after that it resolves to Free.
- Existing integrations and workspace memberships are not deleted or revoked when a plan falls. New integration connections remain blocked by the integration cap, and Better Auth's organization `membershipLimit` callback resolves invitations against the current plan. Existing connections and members are intentionally grandfathered to avoid destructive data/access changes during a billing transition; the exact Better Auth runtime behavior still needs integration verification.
- Existing active workflows also remain configured and are not silently paused. However, the prior code only enforced the workflow cap when activating another workflow, which meant an already-active workflow above a downgraded plan's cap could continue accepting manual, signed-webhook, and scheduled runs.
- Fixed that gap in `createQuotaBoundWorkflowRun`: under the existing workspace advisory transaction lock, the helper now resolves the current plan and selects the oldest active workflows (stable order by `createdAt`, then `id`) up to the plan's workflow limit. Runs are admitted only for workflows in that entitled set. Excess active workflows remain visible and can be paused or rearranged by the workspace administrator, but cannot create new runs until the workspace upgrades or frees an entitled slot.
- Applied the same guard to manual runs, signed webhook deliveries, and scheduled triggers. Stripe subscription synchronization now uses the same workspace advisory-lock key as quota admission and resource-limit checks, so a subscription downgrade and a new run admission serialize against each other rather than racing through different advisory-lock namespaces. Rejected manual/webhook requests return HTTP 402 with a distinct `active_workflow_limit` quota reason; scheduled runs are skipped with a specific diagnostic. The webhook delivery record is still created in the same transaction as the run, so a quota rejection does not consume its delivery ID.
- In-flight runs are not force-cancelled by a downgrade. They finish under their existing lease; PGMQ continuation claims enforce the newly resolved concurrent-run ceiling before admitting the next node. The legacy whole-workflow BullMQ worker does not pre-empt already-running work, so a controlled migration must not claim immediate concurrency revocation for legacy in-flight runs.
- Added focused unit coverage for deterministic grandfathering selection and the monthly quota result reason. This does not replace route-level tests or a real PostgreSQL concurrency test.
- No Stripe subscription was changed, no customer records were altered, and no existing workflow/integration/member was deleted or automatically paused. The changes are source-only; tests, typecheck, lint, Prisma validation and build have not been run.


### Thirty-first-pass review: Stripe checkout concurrency and retry idempotency (2026-12-03)

- Compared the PostgreSQL advisory lock used by checkout creation with the workspace lock used by subscription synchronization and quota admission. Checkout was still using `hashtext(organizationId)`, while the other paths used `hashtextextended(organizationId, 0)`. These are different lock keys and did not serialize the operations as intended.
- Updated checkout to use the same `hashtextextended(organizationId, 0)` key. Checkout reservations, Stripe subscription synchronization, and run-quota admission now share the same workspace lock namespace.
- Added a dedicated Stripe checkout integration suite with a mocked Stripe API and real PostgreSQL persistence. It covers concurrent checkout requests, reuse of an open same-price session, conflict for a different open plan, stable Stripe idempotency-key replay after a simulated timeout, one-time trial enforcement, and request-key rotation after session expiry.
- The concurrent request assertion allows either a conflict response while the reservation is in progress or a successful reuse after the first Stripe session has been persisted. In both cases, only one Checkout Session creation is permitted.
- The timeout-retry test deliberately ages the persisted reservation before retrying. The retry must reuse the same request ID and Stripe idempotency key; a genuinely expired Checkout Session rotates to a new request ID and therefore a new key.
- These tests are source additions only. They have not been executed because no local checkout/database test environment is available in this session. They require the integration PostgreSQL schema to include the latest additive migrations. No Stripe account was contacted, no real Stripe object was created, and no production configuration, database, Railway service, deployment, Actions workflow, or `main` branch was changed.


### Thirty-second-pass review: subscription webhook integration coverage (2026-12-03)

- Reviewed the subscription webhook integration tests against the current handler. Subscription lifecycle events are not synchronized directly from the signed event snapshot; the handler retrieves the current subscription resource from Stripe and synchronizes that snapshot.
- The integration suite previously did not mock this retrieval, so tests could attempt a network request using a deliberately fake Stripe test key. Added a per-test mock of `subscriptions.retrieve` that returns the current resource represented by the signed fixture, while leaving Stripe's webhook signature verification intact.
- Added lifecycle assertions for a finalized cancellation (paid entitlement resolves to Free) and a `past_due` subscription whose paid period has not expired (the existing plan remains entitled during the grace period).
- Corrected the monthly-to-annual update fixture to retain the same Stripe customer ID for the workspace. A workspace is intentionally bound to one Stripe customer; changing the customer ID in that test would correctly trigger the immutable association guard rather than test interval updates.
- The added tests remain unexecuted. They require a PostgreSQL integration database with the current Prisma migrations. No real Stripe API call, customer, subscription, database migration, Railway change, deployment, Actions workflow, or `main` branch modification was made.


### Thirty-third-pass review: Stripe subscription identity and checkout association (2026-12-03)

- Audited Stripe event claiming/release, subscription retrieval, workspace/customer association, checkout completion, subscription upserts, and the existing integration coverage.
- Found that the subscription synchronizer could replace a workspace's current non-terminal subscription with a different Stripe subscription ID if an event for that second subscription reached the synchronizer. This is not a valid plan-change path for this product: Stripe Billing Portal plan changes retain the subscription identity, while checkout creation already blocks workspaces with an active, trialing, or past-due subscription.
- Added a transactionally serialized guard: if a workspace already has a different active, trialing, past_due, or paused subscription, a second subscription ID is rejected. Terminal subscriptions can still be replaced by a later legitimate checkout.
- Added an explicit consistency check between the verified workspace ID supplied by checkout completion and subscription.metadata.organizationId. A mismatch is rejected rather than silently preferring one association.
- Changed checkout completion ordering. It now retrieves the current Stripe subscription and delegates customer/workspace binding to the locked subscription synchronizer before clearing the matching local checkout reservation. A failed association or subscription validation therefore cannot create a premature customer mapping or erase the pending checkout state.
- Added PostgreSQL integration test cases for conflicting active subscription IDs and mismatched workspace metadata. Existing immutable customer mapping and timestamp ordering checks remain in place.
- Existing event lease behavior was rechecked: claims are conditional updates with unique tokens; only the token owner can acknowledge or release; active duplicates receive HTTP 409; completed duplicates receive HTTP 200; failed handlers release their own lease; crashed handlers become reclaimable after 120 seconds. Stripe retrieval is configured with a bounded 15-second SDK timeout/retry policy, but production fault-injection for lease expiry remains outstanding.
- The event timestamp fence still uses Stripe's second-resolution event.created; it cannot totally order two distinct events created in the same second. Subscription retrieval uses the current Stripe resource snapshot, and the per-workspace lock plus subscription identity guard reduce the remaining stale-write surface, but same-second ordering is not mathematically guaranteed.
- The new integration tests have not been executed. No Prisma generation, typecheck, lint, build, or PostgreSQL test run was performed. No Stripe account/API, production database, Supabase migration, PGMQ queue, Railway service, deployment, GitHub Actions, or main branch was touched.

- Follow-up hardening: the one-time trial marker is now written only after the subscription identity and event-order checks pass. The regression test submits a conflicting trialing subscription and asserts that it neither replaces the existing subscription nor consumes the workspace's trial eligibility.


### Thirty-fourth-pass review: Stripe invoices, refunds, disputes and fraud alerts (2026-12-03)

- Reviewed the financial webhook handlers for invoice.paid, invoice.payment_failed, charge.refunded, charge.dispute.created, and radar.early_fraud_warning.created.
- Found that invoice handlers trusted the customer ID on the invoice while synchronizing the referenced subscription independently. A signed but internally inconsistent invoice payload could therefore be attributed to a different customer/workspace than the subscription being reconciled.
- Both invoice.paid and invoice.payment_failed now retrieve the current Stripe subscription and require its customer ID to match the invoice customer ID before synchronizing subscription state. Missing invoice customer IDs also fail closed when a subscription reference exists.
- Added PostgreSQL integration cases for both paid and failed invoices with a mismatched customer. They assert HTTP 500 and no local customer/subscription association is created. Failed webhook event rows are explicitly cleaned up by the fixture.
- Refund, dispute and early-fraud handlers currently record operational review state on StripeEvent (actionRequired/objectId/organizationId); they do not automatically change plan entitlements or implement a chargeback/refund ledger. This is intentionally conservative: financial risk signals must not independently mutate subscription entitlement without an authoritative subscription snapshot or an explicit billing policy.
- Charge disputes and early-fraud warnings resolve the charge through Stripe before deriving the customer association. Refund events use the signed charge object's customer and amount_refunded. A dedicated reconciliation dashboard and end-to-end operational workflow for these alerts remain unimplemented.
- No changes were made to subscription entitlement policy in this pass. No tests, Prisma generation, typecheck, lint, build, or live Stripe calls were executed. No production database, Supabase migration, Railway service, deployment, GitHub Actions, or main branch was touched.

### Thirty-fifth-pass review: billing authorization and workspace isolation (2026-12-03)

- Audited the shared workspace resolver, owner/admin authorization gate, checkout route, customer portal route, and existing PostgreSQL-backed checkout tests.
- Confirmed that billing routes do not accept an organization ID from the request body. They derive the active organization from the authenticated Better Auth session and independently verify a matching membership row for that user. A stale or forged active-organization session value therefore does not grant access to a workspace without membership.
- Confirmed that the shared resolver requires an authenticated session and completed two-factor setup before billing access. Checkout and portal both require the owner/admin role. The role check is performed server-side before parsing or acting on the billing request.
- Confirmed that checkout uses the verified workspace ID for customer metadata, client_reference_id, reservation keys, and subscription metadata. Stripe customer creation uses a stable workspace-scoped idempotency key; the persisted workspace-to-customer mapping is rechecked under the workspace advisory lock before a checkout reservation is created.
- Confirmed that the portal looks up BillingCustomer by the verified workspace ID and passes only that record's Stripe customer ID to Stripe. It does not accept a customer ID or organization ID from the client.
- Added integration tests for unauthenticated billing access, member-role denial for checkout and portal, portal isolation when only another workspace has a Stripe customer, and successful portal creation with the authenticated workspace's own customer.
- No production defect requiring a route change was identified in this pass. The tests exercise route authorization and customer scoping using the existing shared access resolver; a separate test suite for Better Auth's organization-switch/session behavior remains useful.
- The tests have not been executed because this session has no local checkout or configured PostgreSQL integration database. No typecheck, lint, Prisma validation/generation, build, Stripe Test Mode call, production database change, Railway change, deployment, Actions workflow, or main branch modification was performed.

### Thirty-sixth-pass review: authentication sessions and workspace membership (2026-12-03)

- Reviewed Better Auth configuration, the catch-all auth route, Prisma session/member/two-factor models, shared request and server workspace resolvers, and existing workspace/auth integration tests.
- Sessions have a 24-hour absolute expiry, a one-hour updateAge refresh window, and Better Auth cookie caching disabled. Password-reset handling is configured with revokeSessionsOnPasswordReset=true. Rate limits are enabled globally and stricter limits apply to email sign-in, sign-up, and password-reset requests.
- Production startup requires a 32-character Better Auth secret, an explicit BETTER_AUTH_URL, and at least one configured trusted origin. The production auth route returns 503 when the secret is absent. The local fallback secret is not accepted by production configuration checks.
- Two-factor setup is required by both request and server workspace resolvers. The workspace ID is taken from the authenticated session and membership is re-read from the database for each resolution. A removed membership therefore receives 403 on the next protected request even while the user's general session remains valid. The selected workspace is not silently replaced by another membership when that selected membership has been revoked.
- Added unit tests for membership revocation after session issuance, role demotion being reflected from the database, and no fallback to another workspace after revocation. These complement existing tests for unauthenticated access, MFA requirement, forged/non-member active organization, and verified workspace selection.
- The current architecture revokes access to a workspace on the next protected request; it does not necessarily terminate the user's global Better Auth session when one workspace membership is removed. This is intentional isolation behavior, but account-wide session revocation and workspace-specific session termination are separate controls.
- The repository config shows session expiry and password-reset revocation, but this pass did not establish through runtime integration tests whether disabling/reconfiguring MFA revokes all existing sessions, nor did it verify every Better Auth organization plugin invitation/removal endpoint and session-switch edge case. Those remain explicit test targets before production readiness.
- No auth configuration or production behavior was changed in this pass; only regression tests and this audit record were committed. Tests were not executed. No typecheck, lint, Prisma validation/generation, build, live email, production database, Railway change, deployment, Actions workflow, or main branch modification was performed.

### Thirty-seventh-pass review: workspace invitations, membership limits, and owner safety (2026-12-03)

- Verified the repository lockfile resolves Better Auth 1.7.18 and inspected that exact release's organization plugin implementation rather than relying on generic documentation.
- Found and fixed a production-blocking omission: the organization plugin had no `sendInvitationEmail` callback. Invitations could be created without any email delivery path. The callback now sends a transactional email through the existing Resend adapter and links to the application acceptance page. Invitation creation fails closed before persistence when transactional email is not configured; the callback also refuses to silently skip delivery.
- Added the recipient flow at `/accept-invitation?id=...`. It waits for an authenticated, verified session before looking up invitation details, preserves the invitation return path through sign-in and sign-up, checks the recipient email again in the UI, accepts the invitation, and selects the invited workspace. The response shape was checked against Better Auth 1.7.18: organization display data is `organizationName`, not a nested `organization.name`.
- Enabled cancellation of superseded pending invitations on a new invite. An explicit resend reuses the pending invitation ID and refreshes its expiry, matching Better Auth 1.7.18 behavior. Invitation lifetime remains seven days and recipient email verification remains required.
- Found a plan-consistency defect in the previous test assumptions: Free and Pro both have a one-member limit, so an owner already occupies the only seat. The new `invitationLimit` callback reserves only remaining seats, and the existing `membershipLimit` remains the acceptance-time check. Free and Pro workspaces therefore cannot issue invitations that can never be accepted; Teams and Business can reserve their remaining seats.
- Added migration `20261203170000_enforce_workspace_member_capacity`. Database triggers serialize invitation reservations and member inserts on the parent organization row, then enforce the active plan capacity using the current subscription snapshot. This closes the race where concurrent requests could each pass an application-level count and overbook the workspace. The function's direct PUBLIC execution privilege is revoked. This migration has not been applied to Supabase.
- Added a protected Members page for owners/admins, linked in the app navigation. It supports listing members and pending invitations, inviting as member/admin, cancelling invitations, changing member/admin roles, and removing non-self members. The UI does not offer direct owner assignment or owner removal.
- Verified from the Better Auth 1.7.18 source that acceptance rejects missing, expired, non-pending invitations; compares normalized recipient email; requires verified email under the configured policy; atomically claims the pending invitation; enforces the membership limit; and protects the final owner from leaving, removal, or self-demotion. The app delegates these sensitive checks to the plugin rather than reimplementing them in client code.
- Added PostgreSQL integration tests for invitation delivery, wrong-recipient rejection, successful acceptance, one-time use, expiry, replacement/resend semantics, plan-based pending-seat limits, Free-plan no-seat behavior, final-owner protection, cross-workspace acceptance, and concurrent member inserts at the database limit. These tests have not been executed.
- Remaining deployment prerequisites: Railway still needs valid `RESEND_API_KEY` and `EMAIL_FROM` values before sign-up and invitation email can work in production. Do not paste these credentials into chat. The new SQL migration must be applied and validated against a staging database before enabling this code in production.
- No local typecheck, lint, unit/integration test, Prisma validation/generation, build, live email, production database, Railway configuration, deployment, GitHub Actions, or `main` branch change was performed. No claim of runtime success is made.

- Follow-up consistency check: expired invitations remain historically pending in the Better Auth table but are excluded from both the plugin's active pending-invitation count and the database capacity trigger. The member-management UI also hides expired pending records. The expiry regression test verifies a new seat can be reserved after the prior invite expires.

- Follow-up authentication continuity check: Better Auth 1.7.18 issues a `twoFactorRedirect` challenge without an authenticated session. The previous fixed `twoFactorPage` redirect discarded the invitation callback path. The client now routes credential challenges through a callback-aware 2FA page, which restores the safe internal destination after TOTP/backup-code verification and creates a default workspace only for non-invitation sign-ins.

- Final 37th-pass consistency check: callback destinations are parsed against a fixed internal origin and external/protocol-relative/backslash-normalized redirects fall back safely. Credential sign-in now detects Better Auth's `twoFactorRedirect`; the 2FA page restores the original internal destination after TOTP or backup-code verification, including invitation acceptance. Added focused safe-redirect unit cases. The branch compare at the end of this pass is 296 commits ahead and 0 behind `main`, with 58 changed files; `main` remains untouched.


### Thirty-eighth-pass review: Google and Slack OAuth, token lifecycle, and workspace isolation (2026-12-03)

- Re-audited the complete Google and Slack connection path: workspace-admin initiation, short-lived one-time OAuth state, callback, identity verification, encrypted credential persistence, worker token use/refresh, and connection removal.
- OAuth callbacks now require a live session for the same initiating user and the workspace MFA gate, in addition to rechecking current owner/admin membership in the target workspace. A callback from a different account or an expired/revoked session is rejected before exchanging the authorization code.
- OAuth pending-state limits (five per user/workspace, ten-minute lifetime) are now reserved atomically under the workspace advisory lock. Concurrent connect requests cannot overrun the cap.
- Provider identities are serialized across workspaces: Google uses the normalized verified account email; Slack uses the stable team ID, not the mutable workspace display name. Slack reconnects update the display name for an existing team connection rather than creating a duplicate when the workspace is renamed.
- Both callbacks revalidate the provider grant after obtaining the identity lock (Google userinfo; Slack auth.test). This prevents a callback that was waiting behind a concurrent unlink from saving a token that was revoked while it waited.
- Google token refresh now re-reads credentials under a per-connection advisory lock, reuses a token another worker has already refreshed, and checks the conditional update count. Reconnect, refresh, and removal use a consistent lock order.
- Google and Slack unlink operations now coordinate on workspace, provider identity, and connection locks. When the same Google account or Slack team is connected to another RunLattice workspace, removing one local link no longer revokes the shared provider grant and breaks the other workspace. The UI explains when remote authorization is intentionally retained.
- For the last Google link, the refresh token is revoked before local credentials are deleted. For the last Slack link, the refresh token (when present) and access token are revoked before local credentials are deleted. If provider revocation cannot be confirmed, the connection remains stored and the user receives an error.
- Slack token revocation is deliberately described as token revocation, not guaranteed app uninstall: Slack documents that with token rotation, `auth.revoke` revokes a single token without uninstalling the underlying app. Full uninstall uses `apps.uninstall`, which is not assumed to be available to this granular bot-token flow. See the official Slack docs: https://docs.slack.dev/authentication/using-token-rotation/ and https://docs.slack.dev/reference/methods/apps.uninstall/.
- Google revocation can invalidate the user's other grants for the same Google OAuth project, so shared local workspace links are detected and preserved instead of revoking the common grant. See https://developers.google.com/identity/protocols/oauth2/web-server.
- Added PostgreSQL-backed integration coverage for wrong-session rejection, Slack team verification, cross-workspace shared-grant preservation, and final-link token revocation for both providers. Added unit coverage for Slack authorization URL parameters. These tests have not been executed.
- Known operational requirements remain: Google and Slack client IDs/secrets and exact HTTPS callback URLs must be configured in both provider consoles and Railway; the Slack app must request `chat:write`; Google consent must include Gmail send and Sheets scopes; `INTEGRATION_ENCRYPTION_KEY` must be a stable base64-encoded 32-byte key shared by Web and Worker. Never paste secrets into chat.
- No local typecheck, lint, test, Prisma validation/generation, build, live Google/Slack OAuth, production database, Railway configuration, deployment, GitHub Actions, or `main` branch change was performed. No runtime success is claimed.

- Final token-rotation consistency pass: reconnect callbacks now re-read the stored credential ciphertext after acquiring the per-connection lock, so they cannot overwrite a freshly rotated Slack refresh token (or a concurrently refreshed Google credential) with a stale value. Slack authorization responses must provide expiry and refresh token together; refreshed Slack credentials must still be bot tokens with `chat:write` granted. OAuth-state expiry cleanup is scoped to the current workspace.


### Thirty-ninth-pass review: outbound HTTP execution and workflow API data minimization (2026-12-03)

- Fixed an outbound HTTP resource-exhaustion gap: the previous ten-second socket timeout was an inactivity timeout and could be extended indefinitely by a peer that trickled response bytes. The request now has one absolute ten-second deadline covering DNS resolution, connection, and response streaming, using a remaining-time DNS bound and an abort signal on the HTTPS request.
- Expanded the non-public address denylist to include additional special-use IPv4 ranges (`192.31.196.0/24`, `192.52.193.0/24`, `192.175.48.0/24`) and the IPv6 documentation prefix `3fff::/20`. The resolver continues to reject a hostname if any answer is non-public and pins the selected public address for TLS.
- Found and fixed an API data-minimization defect: `GET /api/workflows` previously spread full workflow records, including encrypted webhook-secret ciphertext. It now selects only list fields and the run count.
- `GET /api/workflows/[id]` previously included full run records, which exposed internal `executionContext` and lease metadata to workspace members. The builder does not use run history from this endpoint, so it now returns only the explicit workflow fields it needs and no run records.
- Workflow creation and update responses now use explicit safe field selections. Manual run creation returns only the run ID, status, and creation time rather than the complete internal run record.
- Confirmed that the execution inspector reads only persisted step results and output; HTTP mapped response values remain in the private worker execution context for downstream workflow steps, but are not included in run history output or the workflow API response. The run detail page does not select `executionContext` or `leaseToken`.
- Added tests for additional reserved IP ranges, DNS resolution timeout, safe workflow list/detail responses, and the absence of internal execution state in workflow detail responses. These tests have not been executed.
- No local typecheck, lint, test, build, live outbound HTTP request, production database, Railway configuration, deployment, GitHub Actions, or `main` branch change was performed. No runtime success is claimed.

- External write failure classification was tightened: HTTP 408 and 5xx responses for Discord, Slack, Gmail, Google Sheets append, and non-GET generic HTTP actions are now recorded as `OUTCOME_UNKNOWN`, not ordinary failures. Blocked redirects on write requests are also ambiguous. Explicit provider 4xx rejections remain failures; read-only GET failures remain ordinary failures. Slack's transient API error codes and malformed success confirmations are treated as unknown. BullMQ uses `attempts: 1`, so these uncertain writes are not automatically resent.

### Forty-first-pass review: workflow execution context, conditions, templates, and checkpoint privacy (2026-12-03)

- Reviewed the PGMQ continuation executor, claim/dispatch/consumer path, atomic run checkpoint, stale-run recovery, workflow graph validation, input condition evaluator, template renderer, HTTP response mapping, and the worker adapter.
- Confirmed that condition and template path resolution uses own-property checks and rejects prototype-sensitive segments (__proto__, prototype, and constructor). The template renderer accepts only scalar values, applies explicit output limits, and JSON-encodes interpolated values for JSON request bodies. HTTP response-path extraction is likewise restricted to own-property traversal and bounded scalar values.
- Confirmed that workflow execution context is cloned from persisted JSON before mutation. Completed node results are placed under the workflow's steps namespace; condition evaluation and later templates consume that explicit map rather than traversing JavaScript prototypes or evaluating expressions.
- Confirmed that the PGMQ executor commits the step ledger, updated execution context, next cursor, continuation completion, and next continuation intent through the checkpoint transaction. The run row lock and lease token fence stale workers; the claim path verifies that the continuation node matches the persisted cursor and enforces workspace concurrency before execution.
- Confirmed that the PGMQ worker adapter supplies the HTTP result serializer: a selected responseValue remains available in the private persisted execution context for downstream nodes, while the step ledger and run history retain only httpStatus. This prevents a mapped external response field from being copied into ordinary run history.
- Added a focused continuation-executor regression test asserting both sides of that privacy boundary: the mapped response value remains in execution context, while stepResult and run-history output contain only the sanitized HTTP status.
- No execution-engine behavior change was required by this review. Existing constraints remain: the PGMQ path executes one node per continuation; it does not resume inside an interrupted node; external side effects with uncertain outcomes are not replayed automatically; and PGMQ remains opt-in pending migrations, queue setup, backfill/reconciliation, and staging validation.
- The new regression test and the existing relevant suites have not been executed. No local typecheck, lint, test, Prisma validation/generation, build, database migration, Railway configuration, deployment, GitHub Actions, or main branch modification was performed. No runtime success is claimed.

### Forty-second-pass review: migration ordering and BullMQ-to-PGMQ recovery (2026-12-03)

- Audited the ordered Prisma migration directories alongside the continuation schema, PGMQ dispatcher/consumer, continuation claim path, checkpoint transaction, and stale-run recovery.
- Found a deterministic fresh-database migration failure: 20261203100000_add_continuation_lifecycle already creates WorkflowRunContinuationStatus and adds status, claimToken, claimedAt, completedAt, and their indexes; the later 20261203120000_complete_workflow_continuation_state migration repeated the same CREATE TYPE, ALTER TABLE additions, and indexes.
- Corrected the later migration to a documented no-op. The earlier lifecycle migration remains the single owner of those schema objects, preserving migration order and avoiding duplicate-object errors on a fresh sequential deployment.
- Confirmed that the PGMQ dispatcher only publishes continuations whose run is QUEUED and whose persisted cursor matches the continuation node; pgmq.send, transition to DISPATCHED, and legacy outbox delivery marking occur inside one PostgreSQL transaction.
- Confirmed that the consumer acknowledges only durable terminal outcomes, retains capacity-deferred or currently claimed messages for redelivery, archives malformed payloads, and uses the database continuation claim as the duplicate-delivery fence.
- Confirmed that each next-node continuation is created in the same checkpoint transaction as the completed step and cursor transition, with a deterministic unique dedupe key derived from run ID, step ID, and next node ID. The initial trigger continuation is created atomically with the run and its legacy outbox record.
- Confirmed that PGMQ startup readiness intentionally refuses to start while queued legacy runs lack a cursor-matching pending/dispatched continuation. Existing BullMQ jobs therefore require explicit inventory and reconciliation before switching providers; no automatic historical backfill is performed.
- Recovery semantics remain fail-closed: a stale claimed continuation with no RUNNING step ledger can be released for redelivery only when its claim token and cursor still match the run; once a RUNNING step exists, the run fails and interrupted external actions become OUTCOME_UNKNOWN rather than being replayed.
- Remaining operational risks before activation: no live PostgreSQL migration replay or Prisma migrate validation has been run; no real PGMQ extension/queue has been installed; no historical BullMQ job/outbox inventory or reconciliation has been performed; visibility-timeout/redelivery behavior has not been exercised under concurrent real workers; and PGMQ remains disabled.
- No production database, Supabase, Railway, deployment, GitHub Actions, or main-branch change was made. Tests and type/build checks have not been executed.

### Forty-third-pass review: BullMQ-to-PGMQ cutover guard and legacy-run inventory (2026-12-03)

- Found an operational cutover gap: PGMQ startup previously checked PostgreSQL run/continuation consistency but did not inspect the Redis BullMQ `workflow-runs` queue. A waiting, active, delayed, paused, waiting-children, or prioritized legacy job could therefore remain stranded when the BullMQ worker is disabled in PGMQ mode.
- Added `src/lib/queue-migration-readiness.ts` and a startup guard in `worker/index.ts`. PGMQ startup now queries BullMQ job counts for all pending/executable states and refuses to become ready while any remain. Completed/failed retained history does not block cutover.
- Added unit tests for an empty queue, pending/active/prioritized work, and completed/failed history. Tests have been added but not executed.
- Cutover runbook: (1) stop or pause new workflow-producing triggers and scheduled dispatches; (2) keep the BullMQ worker running while existing `workflow-runs` jobs drain; (3) verify the pending BullMQ state counts are all zero; (4) inspect the PostgreSQL inventory below and resolve every legacy RUNNING or unseeded QUEUED run; (5) take recoverable database and Redis backups; (6) apply and validate Prisma migrations and create the PGMQ queue in staging; (7) only then switch the worker provider and start PGMQ. Do not start PGMQ merely by changing the environment variable while the legacy queue is non-empty.
- Read-only PostgreSQL inventory for the cutover review: `SELECT r.status::text, COUNT(*) FROM "WorkflowRun" r GROUP BY r.status ORDER BY r.status;`; `SELECT r.id, r."workflowId", r."createdAt", r."startedAt", r."currentNodeId", r."leaseToken", COUNT(s.id) FILTER (WHERE s.status = 'RUNNING') AS running_steps, COUNT(s.id) AS total_steps FROM "WorkflowRun" r LEFT JOIN "WorkflowRunStep" s ON s."runId" = r.id WHERE r.status IN ('QUEUED','RUNNING') GROUP BY r.id ORDER BY r."createdAt";`; and `SELECT c.status::text, COUNT(*) FROM "WorkflowRunContinuation" c GROUP BY c.status ORDER BY c.status;`.
- Reconciliation policy: a legacy QUEUED run without a cursor is not auto-converted. It may be seeded at its trigger only after verifying it has no step ledger rows and has never started; otherwise it requires manual case review. A legacy RUNNING run must be allowed to finish under BullMQ or be handled by stale-run recovery; it must not be replayed from the trigger. Any interrupted external action remains OUTCOME_UNKNOWN. Completed/failed/cancelled runs are historical and are not re-enqueued.
- The startup guard is intentionally conservative and may require draining stale BullMQ jobs even when their corresponding database runs are already terminal. Remove or reconcile those jobs deliberately; do not silently delete queue state.
- Remaining limitations: this guard reads BullMQ queue counts at startup only; operators must keep the legacy queue drained during the cutover window and stop old worker instances. It is not a distributed lock across deployments. No live Redis/BullMQ inventory, PostgreSQL inventory, backup, staging migration, or cutover was performed.
- No Supabase, Railway, production database, deployment, GitHub Actions, or `main` branch change was made. Typecheck, lint, tests, and build have not been executed.

### Forty-fourth-pass review: PGMQ redelivery, stale leases and worker overlap (2026-12-03)

- Reviewed the full continuation claim, executor, heartbeat, consumer, checkpoint and stale-run recovery path, including the 120-second PGMQ visibility timeout and 20-second database heartbeat.
- Duplicate PGMQ delivery while a continuation is already CLAIMED does not execute the node again: the database status/lease claim rejects the duplicate. The consumer leaves the duplicate message unacknowledged while the durable claim remains non-terminal; the original processing attempt can still acknowledge the message after its terminal checkpoint.
- The PGMQ visibility timeout is not extended by the run heartbeat. If a node takes longer than 120 seconds, the same message may be delivered again and its read count increases, but the claim fence prevents a second external action. Repeated deliveries currently produce a warning at the configured threshold; they are not automatically discarded.
- Heartbeats update only the run still owned by the same lease and verify the matching continuation claim in the same transaction. If the lease has changed, the heartbeat cannot keep the stale worker alive. The five-minute recovery threshold is separate from the 120-second queue visibility window.
- Recovery is fail-closed. It may release a stale claim only when the continuation token matches the run lease, the continuation node matches the persisted cursor, and no RUNNING step ledger exists. A mismatched token/cursor or any RUNNING step causes the run to fail; interrupted action steps become OUTCOME_UNKNOWN and are not replayed.
- Added a regression test covering stale claimed continuations whose lease token or cursor no longer matches. Existing tests also cover pre-step release, interrupted external actions, heartbeat fencing, duplicate claims, and checkpoint failure after an external side effect.
- A worker that loses its lease while an external request is already in flight cannot be forcibly stopped by the database. Its later checkpoint is fenced; the run remains failed/OUTCOME_UNKNOWN. This is deliberate at-most-once protection, not exactly-once delivery.
- No code defect requiring a runtime behavior change was confirmed in this pass. Remaining proof gaps: no concurrent real-PostgreSQL worker test, no Redis/PGMQ visibility-timeout experiment, no process-kill test during an external request, and no load test around workspace concurrency.
- Tests have been added but not executed. No database migration, PGMQ activation, Redis/PGMQ production operation, Railway, Supabase, deployment, GitHub Actions, or main-branch change was made.

### Forty-fifth-pass review: workflow deletion, queued runs and cascade behavior (2026-12-03)

- Found that workflow deletion previously removed the scheduler and immediately deleted the workflow. Because run, step, outbox and continuation records cascade from WorkflowRun/Workflow, this could erase the durable audit trail while a run was QUEUED or RUNNING, including an in-flight external action whose final outcome had not yet been checkpointed.
- Changed DELETE /api/workflows/[id] to pause the workflow under the workspace advisory lock, remove its schedule, then reacquire the same workspace lock and count QUEUED/RUNNING runs before deletion. If any remain, the endpoint returns HTTP 409, leaves the workflow PAUSED, and preserves all run/step/continuation records. The operator can allow queued work to be cancelled by the worker, let active work finish, or reconcile it before retrying deletion.
- The workspace advisory lock serializes the final deletion check against quota-bound run creation. A stale request that read ACTIVE before the pause either commits its run before the deletion check (which then blocks deletion) or reaches the database after deletion and cannot create a run against the removed workflow.
- Scheduler removal happens after the durable pause. A scheduler tick already in flight re-reads the workflow and checks ACTIVE before creating work. If schedule removal fails, deletion fails closed and the workflow remains paused.
- Added route tests for successful deletion only after pause/scheduler removal and for HTTP 409 when queued/running executions exist. Tests have been added but not executed.
- Confirmed the PGMQ claim path cancels a queued run when its workflow is inactive or detached from a workspace. The legacy BullMQ worker also checks workflow ACTIVE before claiming and again before executing nodes. PGMQ messages whose continuation row was removed by a completed workflow deletion are treated as not_found and acknowledged; a legacy job for a deleted run is skipped because the run no longer exists.
- Data-retention decision remains open: once there are no QUEUED/RUNNING runs, successful workflow deletion still cascades and permanently deletes its completed/failed run history, step results, outbox row and continuation records. This pass prevents loss of active execution evidence but does not implement an archive, export-before-delete, or configurable retention period. Confirm this product policy before launch.
- Organization deletion has a separate schema behavior: Workflow.organizationId uses ON DELETE SET NULL, while organization-owned integration credentials and OAuth state cascade. The continuation claim path detects a detached workflow and cancels a queued run; historical workflow/run data remains detached. A dedicated organization-deletion archival/retention workflow was not found in this pass and remains to be reviewed.
- No production database, Railway, Supabase, queue, deployment, GitHub Actions, or main-branch change was made. Tests, typecheck, lint, Prisma validation and build have not been executed.

### Forty-sixth-pass review: workspace/account deletion, billing orphaning and retained records (2026-12-03)

Scope reviewed: Prisma relations for User, Session, Account, Member, Invitation, Organization, Workflow, WorkflowRun, IntegrationConnection, OAuth state, BillingCustomer, BillingSubscription and StripeEvent; Better Auth organization plugin configuration; billing webhook/synchronization; webhook and continuation admission paths.

Findings:

- There is no custom account-deletion route in `src/app/api`, and the Better Auth configuration does not enable a dedicated user-deletion plugin or custom user-deletion lifecycle hook. Therefore this pass cannot claim that user self-service deletion is implemented. If a user row is deleted through an administrative/database path, Session, Account, TwoFactor and Member rows cascade; Workflow.userId becomes NULL; the Organization itself is not automatically deleted. A workspace can consequently remain with no members unless the organization is explicitly deleted or reassigned.
- Better Auth's organization plugin is enabled. Its organization data model has no custom pre-delete policy in this configuration. No application-level workflow was found that first pauses every workflow, drains/cancels queued work, exports run history, revokes provider credentials and reconciles Stripe before organization deletion.
- Organization deletion cascades Member, Invitation, IntegrationConnection, AI usage, AI provider credentials, OAuth states, BillingCustomer and BillingSubscription. Workflow.organizationId uses SET NULL, so workflows and their WorkflowRun/steps/continuations remain detached rather than being cascaded by organization deletion. StripeEvent.organizationId also uses SET NULL.
- The detached-workflow behavior is partially fail-closed: webhook admission requires a non-null organizationId; PGMQ continuation claim detects a detached workflow and atomically cancels a still-QUEUED run; scheduled/manual admission paths require a live workspace association. A worker already executing an external request cannot undo that request; its checkpoint/lease rules still apply. No external side effect is reversed by workspace deletion.
- Critical billing lifecycle gap: deleting an organization cascades the local BillingCustomer and BillingSubscription mappings but does not itself cancel the remote Stripe subscription or customer. A later signed Stripe subscription event can still carry the old organizationId in metadata. `syncStripeSubscription` then attempts to recreate a local BillingCustomer for a workspace that no longer exists, which fails its foreign-key constraint; webhook delivery can repeatedly fail until manually reconciled. The remote subscription may remain billable while the workspace has been deleted.
- The current billing checkout and portal routes are workspace-session gated and require owner/admin membership. They do not provide a workspace deletion preflight or Stripe cancellation saga. The Stripe webhook is idempotent and lease-protected, but that does not solve a deleted workspace's missing customer mapping.
- Organization deletion therefore must be treated as a launch blocker for paid workspaces until a durable deletion lifecycle is implemented. Safe design required: mark workspace DELETING under the same advisory lock used by admissions; reject new run/invitation/integration/checkout activity; pause schedules; reconcile or cancel queued work and preserve running/OUTCOME_UNKNOWN evidence; cancel Stripe subscriptions and verify terminal state; revoke provider credentials; then delete or archive workspace data according to an explicit retention policy. Persist a deletion job/tombstone and Stripe customer/subscription identifiers outside the cascading organization relation so retries remain possible after partial failure. Do not rely on a single synchronous request to complete this saga.
- User deletion also needs an explicit product policy for sole owners: transfer ownership, delete the workspace through the deletion saga, or retain an ownerless workspace in a recoverable state. Blindly cascading the user's membership is not sufficient.
- No code change was made in this pass because safely implementing deletion requires a product decision about ownership transfer, historical run retention, paid subscription cancellation, and data-erasure timing. No production data was deleted or modified. No Stripe API calls, migrations, deployment, Railway/Supabase changes, Actions, or main-branch changes were made. Tests/typecheck/lint/Prisma validation/build were not executed.


### Forty-seventh-pass review: durable workspace deletion contract (2026-12-03)

Scope: direct inspection of `prisma/schema.prisma`, `src/lib/auth.ts`, the workflow DELETE route, billing core, Stripe client configuration and the existing deletion findings from the forty-sixth pass.

Confirmed current-state gaps:

- `Organization` has no lifecycle status or deletion-request timestamp. The application cannot distinguish an active workspace from one that has begun deletion using a durable database state.
- There is no independent deletion-job/tombstone model. The current schema has no durable record that can resume a partially completed workspace deletion after the organization row or its cascading relations are removed.
- `BillingCustomer` and `BillingSubscription` both reference `Organization` with `ON DELETE CASCADE`. Their Stripe customer and subscription identifiers are therefore lost locally when the organization is deleted, even though deleting the local rows does not cancel the remote Stripe resources.
- `StripeEvent.organizationId` uses `ON DELETE SET NULL`, which preserves the event row but does not by itself preserve a reliable workspace-to-Stripe reconciliation path.
- The Better Auth organization plugin configuration has invitation hooks only; it does not define a workspace deletion preflight/saga. No custom account-deletion lifecycle was found in the inspected auth configuration.
- `Workflow.organizationId` uses `ON DELETE SET NULL`; run history remains attached to the workflow, but the workflow becomes detached. This is not equivalent to a deliberate archive or retention policy.
- Provider credentials, OAuth states, memberships, invitations, AI credentials/usage and billing mappings are among the organization-owned relations that cascade. Revocation of external provider grants is not guaranteed by deleting local ciphertext.

Required durable deletion model before enabling self-service deletion:

1. Add an explicit workspace lifecycle state, initially `ACTIVE` and then `DELETING`. All admission paths must reject a workspace that is not ACTIVE. This check must occur inside the same workspace advisory-lock transaction used by run admission, invitation/member capacity, integration changes and checkout reservation; a request-time check outside the transaction is not sufficient.
2. Add an independent deletion record keyed by an immutable workspace identifier, without a cascading foreign key to `Organization`. It must retain the Stripe customer/subscription identifiers and a minimal provider-revocation inventory required to reconcile remote cleanup. It must not retain credential plaintext or duplicate secret ciphertext unnecessarily.
3. Make deletion requests idempotent. A repeated request returns the existing deletion job rather than creating a second cancellation/revocation sequence. Store explicit state, attempt timestamps, bounded error details, and a lease/token for concurrent workers.
4. Pause scheduled workflows and stop new trigger admission before processing pending work. Reconcile QUEUED runs and continuations; never replay a node whose external side effect is OUTCOME_UNKNOWN. An in-flight network request cannot be recalled or rolled back by changing a database status.
5. Cancel every known Stripe subscription and verify the resulting remote status before deleting the local billing mapping. If Stripe is unavailable or returns an ambiguous result, keep the deletion job retryable and preserve the identifiers. Customer deletion is a separate final step and must not be used as a substitute for subscription cancellation.
6. Revoke Google/Slack and other provider grants using provider-specific APIs where supported. Local credential deletion is not proof of remote revocation. Persist which revocations were confirmed, failed, or unsupported.
7. Only after external reconciliation should the process apply the selected retention/erasure policy and remove workspace-owned data. Keep a minimal non-secret tombstone long enough to make duplicate Stripe webhooks and delayed provider callbacks harmless.
8. Webhook handlers must recognize a deletion tombstone and safely acknowledge events for a deleted/deleting workspace without recreating a billing mapping or retrying a foreign-key failure indefinitely. Preserve an audit record of the event and the reconciliation result.

Account deletion must be a separate policy layered over workspace deletion:

- A user who is the sole owner cannot simply be deleted while leaving an ownerless workspace. The flow must require ownership transfer to another eligible member or explicitly start the workspace deletion saga.
- Removing one member from a multi-member workspace must not delete the workspace or its shared billing/provider resources.
- Session revocation and account-data erasure must be explicit, and must not be confused with workspace resource cleanup.
- The product must define how shared run history, audit records, and data authored by a departing member are retained or erased before implementing account self-service deletion.

Safety invariants and required tests:

- A workspace marked DELETING cannot admit a manual, webhook, or scheduled run; cannot activate a workflow; cannot accept an invitation; cannot add an integration; and cannot create a Stripe checkout or portal session.
- A deletion job can be retried after process termination at every external-call boundary without losing Stripe/provider identifiers or repeating a confirmed destructive operation.
- Concurrent deletion requests and concurrent workers cannot issue conflicting terminal transitions.
- Stripe webhook delivery after deletion cannot recreate BillingCustomer/BillingSubscription rows for a missing organization.
- A failed or ambiguous Stripe cancellation leaves the deletion pending and retains the identifiers; it must never be treated as success.
- A run with an external side effect in flight or OUTCOME_UNKNOWN is not reported as safely cancelled. Its evidence is retained according to the agreed retention policy.
- Deletion of one member does not revoke a provider connection still shared by another workspace member or delete a workspace with other members.
- The tombstone retention period, workflow/run-history retention, legal/accounting retention, and personal-data erasure schedule remain product/legal decisions and must be specified before destructive implementation.

Decision for this pass: no schema or runtime code was changed. Implementing only a status column without atomically guarding every admission path would create a false sense of safety; implementing only a tombstone without making Stripe/webhook reconciliation consume it would leave the billing orphaning bug intact. The durable contract above is the prerequisite for the next implementation pass.

No Stripe API calls, customer/subscription cancellations, provider revocations, production database changes, migrations, deployment, Railway/Supabase changes, GitHub Actions, or main-branch changes were made. No tests, typecheck, lint, Prisma validation or build were run.


## Workspace deletion lifecycle implementation

The workspace deletion contract now has an additive Prisma model and an independent tombstone:

- `Organization.status` is `ACTIVE` or `DELETING`; the deletion request records its timestamp.
- `WorkspaceDeletion` has no foreign key to `Organization`, so its Stripe customer, subscription and checkout-session identifiers survive the organization cascade. Both the tombstone and `WorkflowRunContinuation` have row-level security enabled and explicit Supabase Data API role revocation/deny policies; the continuation table was created after the original public-table hardening migration.
- The owner-only `POST /api/workspace/deletion` endpoint requires an explicit `confirmation: "DELETE"` payload; `GET /api/workspace/deletion?organizationId=...` returns sanitized progress and manual-revocation requirements without exposing ciphertext. Its transaction uses the workspace advisory lock, snapshots encrypted integration credentials, marks the organization `DELETING`, pauses workflows, cancels queued runs and fails their pending/dispatched continuation records.
- Better Auth's direct organization deletion endpoint is disabled. Invitation creation/acceptance and member addition/role changes reject a deleting workspace.
- Request workspace resolution, workflow writes, integration writes, OAuth callbacks, run admission, BullMQ claims and PGMQ continuation claims all recheck the lifecycle state. A legacy worker stops after the current node; a queued continuation in a deleting workspace is finalized as cancelled. AI usage reservations also share the workspace lock; deletion waits for reserved AI requests to settle, with stale reservations expired after five minutes.
- The worker cancels all open Stripe Checkout sessions for the retained Stripe customer, enumerates subscriptions (including subscriptions created after the request snapshot), cancels them and verifies terminal state. The worker also waits for recent durable Checkout reservations to settle. Final local deletion waits through a ten-minute billing grace period and performs a final Stripe reconciliation, covering in-flight checkout and short-lived portal sessions.
- Google, Slack and Discord credentials are revoked before their local connection rows are removed. Shared Google/Slack authorizations are preserved while another workspace still references the same provider identity.
- User-owned HTTP API keys and AI provider keys require manual revocation. The worker changes the deletion to `BLOCKED`, retains the encrypted inventory and waits for an owner to attest revocation through `POST /api/workspace/deletion/confirm`. This is an explicit manual attestation, not provider-side verification. Owners can inspect the sanitized inventory with the status endpoint and retry a blocked saga through `POST /api/workspace/deletion/retry` after correcting the underlying issue. The confirmation body is `{ organizationId, connectionId, confirmation: "I_HAVE_REVOKED_THIS_CREDENTIAL" }`; the retry body is `{ organizationId }`.
- The worker removes BullMQ repeatable schedule definitions, repeats that removal at the final billing reconciliation, and purges workflow runs, webhook deliveries and workflow definitions in bounded batches before deleting the Organization. This is necessary because the Workflow-to-Organization relation uses `ON DELETE SET NULL`; relying on the Organization cascade alone would leave orphaned workflows and their run history.
- Only after active/queued runs are gone, Stripe cancellation is verified and every provider inventory entry is marked revoked does the worker delete the Organization. The independent tombstone is then marked `COMPLETED` and its credential inventory is cleared.
- The Stripe Customer object itself is deliberately not deleted by this saga. Stripe financial records and customer PII retention/anonymization require a separate documented policy; workspace deletion must not be described as complete erasure from Stripe until that policy and implementation exist. Tombstones currently have no automatic expiry because they absorb delayed Stripe events; define a retention window and minimize or anonymize requester identifiers before a privacy-complete launch. Account deletion remains a separate, unimplemented lifecycle.
- Delayed Stripe subscription/checkout/invoice events consult the tombstone and are acknowledged without recreating local billing mappings.

Safety limits and unresolved validation:

- The deletion worker has not been run against Stripe test mode or real Google/Slack/Discord test grants. It must be tested with provider-owned test accounts before production use.
- The owner confirmation endpoint trusts the owner's explicit attestation for user-owned API keys; it cannot independently verify revocation at arbitrary providers.
- Discord webhook removal now revokes the remote webhook before deleting the local connection. Existing connections removed before this fix may already have lost the local webhook URL and still require manual review.
- Account deletion is a separate lifecycle and is not implemented by this workspace deletion saga.
- The migration is additive and has not been applied to any database. Prisma generation/validation, Postgres migration replay, unit/integration tests and production preflight remain mandatory.


## Migration execution safety

- `worker:start` starts only the worker process; it does not apply database migrations during restarts. The explicit `db:release` command runs baseline + `prisma migrate deploy` and must be executed as a separately approved one-off release step after backup, schema review and preflight. It has not been run from this branch.


### Forty-eighth-pass implementation and safety hardening (2026-12-04)

- Added lifecycle admission checks to the run-quota service and a regression test proving a DELETING workspace cannot create a new run.
- Added a durable checkout-reservation drain check so a recent checkout request that has not yet persisted its session cannot be missed by the final Stripe reconciliation.
- Added Stripe ownership checks before cancellation: customer metadata must match the retained workspace, checkout session metadata/client reference must match, and subscriptions must belong to the verified customer (or carry matching workspace metadata when no customer mapping exists). Open Checkout session pagination is bounded; expiry races are re-read and treated as terminal only when confirmed.
- Added durable schedule-removal tracking. Scheduled repeatable jobs are removed when deletion starts and again at the end of the billing grace period, covering a schedule sync that was already in flight.
- Workspace data is purged in bounded transactions: workflow runs (with their step/outbox/continuation cascades), webhook deliveries, then workflow definitions. Finalization verifies that no workflow/run/webhook rows remain before deleting the Organization. This avoids orphaned Workflow rows because the Organization relation uses SET NULL and avoids one unbounded cascade transaction.
- Added progress counts for remaining runs, workflows, webhook deliveries and AI reservations to the sanitized deletion status endpoint. Added an owner-facing Workspace settings panel with typed DELETE confirmation, progress polling, manual credential attestation and retry controls. The request endpoint also requires the exact workspace ID displayed by the page and rejects a stale tab if the active workspace changed; an integration regression test covers stale-tab rejection and a valid request. The completed-deletion status page retains a workspace switcher so users can return to their other workspaces. The request endpoint also requires the exact workspace ID displayed by the page and rejects a stale tab if the active workspace changed; an integration regression test covers stale-tab rejection and a valid request.
- Added RLS checks for the WorkspaceDeletion and WorkflowRunContinuation internal tables, plus delayed-Stripe-webhook, checkout-reservation, run-admission and batched-purge regression tests.
- Changed `worker:start` so worker restarts never run migrations implicitly. `db:release` is the explicit one-off command and now validates the Prisma schema before baseline/deploy.

Validation status: tests, typecheck, lint, Prisma validation, migration replay and build have **not** been executed because this session has no local repository checkout or isolated disposable PostgreSQL/Redis environment. No migrations were applied; no Stripe or OAuth provider API calls were made; no deployment, GitHub Actions, Railway/Supabase changes or main-branch changes were made.

Remaining launch blockers include the separate account-deletion lifecycle, Stripe Customer/PII retention policy, tombstone retention/anonymization policy, provider test-account verification, staging migration replay, Stripe test-mode end-to-end testing, and the full automated test/typecheck/lint/build preflight.


### Forty-ninth-pass local validation safety (2026-12-04)

- Added `npm run preflight` to run Prisma validation, typecheck, lint, unit tests, integration tests and production compilation in a single local sequence.
- Added an automatic `pretest:integration` guard. It loads the local `.env`, permits only loopback PostgreSQL and Redis endpoints, requires `DATABASE_URL` and `DIRECT_URL` to target the same database/port/schema, and checks for a base64-encoded 32-byte test encryption key. This prevents accidental integration-test writes against Railway, Supabase or another remote environment.
- Added unit tests for the guard's local acceptance, remote-host rejection, mismatched database target rejection and invalid encryption-key rejection.
- Added `docs/TESTING.md` and updated README API/status information. The README now distinguishes the disabled PGMQ continuation path from the default BullMQ worker and does not claim that the current branch's integration suite has passed CI.
- The guard script was syntax-checked and exercised in an isolated Node 22.16 environment: valid loopback URLs were accepted; a remote PostgreSQL URL and mismatched local database ports were rejected. This is not a substitute for running the repository's Vitest suites.

The full `npm run preflight` remains unexecuted: this session still has no checkout of the complete repository, dependency installation, disposable PostgreSQL database or Redis service. No migrations, remote databases, provider APIs, deployments, GitHub Actions or production infrastructure were touched.
