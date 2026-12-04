# Local validation and release preflight

Run the full local validation sequence from the repository root:

```bash
docker compose up -d
cp .env.example .env
# Set local DATABASE_URL, DIRECT_URL, REDIS_URL and a test-only INTEGRATION_ENCRYPTION_KEY.
npm install
npx prisma generate
npx prisma migrate deploy
npm run preflight
```

`npm run preflight` runs, in order:

1. Prisma schema validation.
2. TypeScript typecheck and migration-script syntax check.
3. ESLint.
4. Unit tests.
5. PostgreSQL/Redis integration tests.
6. Production compilation.

Before integration tests start, npm automatically runs `pretest:integration`. The guard loads `.env` and rejects non-loopback PostgreSQL and Redis URLs. This is deliberate: integration tests create and delete records, so they must never target Railway, Supabase or another remote environment. `DATABASE_URL` and `DIRECT_URL` must point to the same local database. Use a disposable local database if you need to preserve local development data.

The guard checks that `INTEGRATION_ENCRYPTION_KEY` is a base64-encoded 32-byte key. Use a test-only key; never copy a production key into a local test environment.

## What this does not do

- It does not apply migrations to a remote database.
- It does not deploy to Railway, Vercel or another host.
- It does not create Stripe products, subscriptions or customers.
- It does not call Google, Slack or Discord provider APIs.
- It does not prove that production secrets, OAuth callbacks, email delivery, backups or provider revocation are configured correctly.

After local preflight passes, run the separate staging release checklist in `docs/free-infrastructure-migration.md`. A successful local preflight is necessary, not sufficient, for production release.
