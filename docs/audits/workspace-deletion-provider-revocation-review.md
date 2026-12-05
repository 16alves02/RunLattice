# Workspace deletion: provider revocation review

Date: 2026-12-05
Branch: `migration/free-infrastructure-audit`

## Scope

Reviewed:

- `src/lib/workspace-deletion-worker.ts`
- `src/lib/workspace-deletion.ts`
- `src/app/api/workspace/deletion/route.ts`
- `src/app/api/workspace/deletion/confirm/route.ts`
- `src/app/api/workspace/deletion/retry/route.ts`
- `src/lib/continuation-claim.ts`
- `worker/index.ts`

This is a static source review. No repository test suite, live database, Stripe account, Google OAuth account, Slack workspace, or Discord webhook was exercised.

## Confirmed safeguards

- Workspace deletion is owner-only and requires explicit `DELETE` confirmation.
- The request is serialized with the workspace advisory lock and changes the workspace to `DELETING` before queuing the deletion tombstone.
- Queued workflow runs are cancelled and pending/dispatched continuations are failed in the same transaction.
- Continuation claiming checks both workflow and workspace state, preventing a queued continuation from starting after the workspace becomes inactive.
- Provider credentials are inventoried before local workspace deletion.
- Google and Slack grants shared by another local workspace are not revoked when one workspace is deleted.
- Manual-only credentials block final deletion until an owner explicitly attests to revocation.
- Stripe reconciliation and provider revocation happen before organization deletion; a durable tombstone remains for delayed Stripe callbacks.
- Final deletion checks that workflow data, active runs, AI reservations, and credential inventory are clear.

## Blocking finding: provider HTTP calls occur inside a database transaction

`processInventoryEntry` holds a Prisma transaction and PostgreSQL advisory locks while making external HTTP requests to Google, Slack, or Discord. The transaction has a 25-second timeout, while each provider request can independently wait up to 10 seconds. Slack can require sequential refresh-token and access-token revocation calls.

Consequences:

1. Slow provider responses can consume the transaction timeout while holding workspace, identity, and connection locks.
2. A provider may successfully revoke a credential while the database transaction subsequently times out or rolls back. The next attempt then sees the credential as still pending and repeats the remote revocation.
3. Google revocation currently treats every non-2xx response as a failure. The code does not distinguish an already-invalid/revoked token from a transient or otherwise unsafe failure, so a successful remote revocation followed by a database rollback can leave deletion blocked.
4. The current unit tests mock the database and do not exercise provider/network failure windows or lock contention.

This is not evidence that the worker has already failed in production; it is a reliability and availability risk in the current implementation.

## Required remediation before production use

1. Replace network calls inside the database transaction with a durable provider-revocation state machine.
2. Persist a per-credential attempt/lease before calling the provider, release database locks during network I/O, then reacquire locks and verify the lease and credential identity before recording the result.
3. Define provider-specific idempotency/reconciliation rules. Do not treat arbitrary 4xx responses as proof of revocation.
4. Ensure a stale worker cannot overwrite a newer credential rotation, reconnect, or revocation result.
5. Add integration tests for provider success followed by database failure, timeout, duplicate worker delivery, stale lease, concurrent reconnect/unlink, and shared grants across workspaces.
6. Test against provider test accounts and a disposable PostgreSQL instance before enabling workspace deletion in a live environment.

## Release status

**Not production-validated.** Do not enable or rely on automated workspace deletion in production until the remediation and validation above are complete. No production migration, provider API call, or deployment was performed during this review.
