# epay-node

Express/TypeScript port of the ePay Java Spring Boot backend, built to deploy on **Vercel (serverless)** with **Supabase Postgres** and **Prisma**.

## What it is

A faithful port of the 20-module Java monolith:

- **Auth**: register/login (lockout escalation, 2FA, sessions), JWT+refresh with rotation/blacklist, verify, password reset, profile/settings, KYC (documents, tiers, admin review), PDF statements
- **Wallet**: multi-currency balances, transfer, swap, PIN, admin adjust/refund, internal maintenance/investment/savings debit+credit endpoints
- **Deposits/Withdrawals**: Paystack + Flutterwave initiate/verify, HMAC-verified webhooks, bank payouts with auto-refund on failed transfers
- **Bank / Beneficiaries / Bills / Investments / Virtual cards / Blacklist / History** (state-machine timeline, hidden/restore, admin audit) / **Support** (chat bot, FAQs, articles, tickets) / **Developer portal** (apps, keys, webhooks, signed deliveries, retries)
- **Admin**: users, wallets, transactions, tickets, super/staff management, liquidity ledger, maintenance-fee engine (~30 endpoints), developer admin, card fees
- **Cron**: liquidity sync (30 min), webhook retry (1 min), monthly maintenance batch - via Vercel Cron
- Same `ApiResponse{success, message, data}` envelope, same route paths, same JWT claim shape (tokens interop with the Java backend when `JWT_SECRET` matches)

## Layout

```
api/index.ts        Vercel serverless entry
src/app.ts          Express app + filter stack (bot, input, rate limit, auth, audit)
src/common/         jwt, middleware, paystack/flutterwave clients, notifications,
                    history recorder, wallet core (locking), maintenance usage
src/modules/        one folder per Java module
prisma/schema.prisma  full data model (all ~50 tables)
prisma/init.sql       copy of the Java Flyway V1 migration - run this on Supabase
src/seed.ts          currencies, super admin, fee configs
```

## Local development

```bash
npm install
cp .env.example .env     # fill in DATABASE_URL etc.
npm run dev             # tsx watch on :8029
```

## Database setup (Supabase)

1. Create a Supabase project.
2. Open **SQL Editor** and paste the contents of `prisma/init.sql` (the original Flyway schema). Run it.
3. Copy the **Connection Pooling / Transaction** connection string (port 6543, `?pgbouncer=true&connection_limit=1`) into `DATABASE_URL`. Use the direct string (5432) only for one-off scripts like the seed.
4. `npm run seed` to create the default currencies, fee configs and (if `SUPER_ADMIN_*` env is set) the super admin.

Never run `prisma migrate` against this database - the schema of record is the SQL/`init.sql` lineage, same as the Java Flyway setup.

## Deploy to Vercel

```bash
npm i -g vercel
vercel            # link the project
vercel --prod
```

Set these environment variables in the Vercel dashboard (Project ? Settings ? Environment Variables):

| Variable                                        | Notes                                                                                                                         |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                  | Supabase **pooler** string (6543)                                                                                             |
| `JWT_SECRET`                                    | **Same base64 secret as the Java backend** if both run side by side                                                           |
| `REDIS_URL`                                     | Upstash Redis (token blacklist, rate limits, lockout) - strongly recommended; without it these degrade to per-instance memory |
| `PAYSTACK_SECRET_KEY`, `FLUTTERWAVE_SECRET_KEY` | gateway credentials                                                                                                           |
| `CRON_SECRET`                                   | protects `/api/cron/*` (Vercel Cron sends it as Bearer)                                                                       |
| `INTERNAL_SERVICE_SECRET`                       | guards `/wallet/internal/*`                                                                                                   |
| `GMAIL_USERNAME`, `GMAIL_APP_PASSWORD`          | SMTP email                                                                                                                    |
| `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD`     | used by `npm run seed` once                                                                                                   |
| `APP_URL`                                       | used in reset-password links                                                                                                  |

Vercel Cron jobs are pre-wired in `vercel.json` (liquidity-sync every 30 min, webhook-retry every minute, maintenance batch monthly on the 1st at 00:30 UTC). Hobby plan: cron jobs run daily at most on the free tier except the minute-level one (needs Pro) - adjust schedules there if needed.

### Supabase webhook endpoints

Point Paystack/Flutterwave webhook URLs at:

- `https://<your-app>.vercel.app/webhook/deposit/paystack`
- `https://<your-app>.vercel.app/webhook/deposit/flutterwave`
- `https://<your-app>.vercel.app/webhook/withdraw/paystack`

## Known deltas vs the Java backend

- File uploads (KYC docs, profile images) validate and hash files but only store a reference - plug in Vercel Blob / S3 where marked in `kyc.routes.ts` / `settings.routes.ts`.
- The monthly maintenance batch processes 500 users per cron invocation (60s serverless limit); if you exceed that, let the cron re-trigger while `remaining` is true.
- Redis is optional; on serverless without Redis, rate limiting and the token blacklist work per-instance only.
- Bills and virtual cards are internally simulated, exactly as in the Java code (no external biller; no Sudo Africa client).

## Verify parity

```bash
npm run typecheck
npm run build
npm run dev
curl http://localhost:8029/v1/health
```

## Security notes (dependency audit)

The dependency tree is audited clean except one advisory that currently has no
fixable version anywhere upstream:

- **`effect <= 3.22.0`** (GHSA-7589-6fvf-x4pw, ReDoS in `Schema.TemplateLiteral`
  compiled regex), pulled in by `@prisma/config` — a **Prisma CLI** internal.
  It runs only when you execute `prisma generate`/`migrate` locally; it is not
  reachable from the deployed API. Tested mitigations:
  - `effect@4` (the patched major) breaks the Prisma CLI config loader.
  - No 3.x patch exists; every Prisma release from 6.13 through the 8.0 RC
    depends on the vulnerable line.
  - The analogous `deepmerge-ts` advisory IS fixed via an npm override
    (`"deepmerge-ts": "^8.0.2"` in package.json).

`.npmrc` therefore disables audit/fund noise on install. After a Prisma
upgrade, re-check with `npm audit --omit=dev` and remove the suppression once
upstream ships a patched `effect`.

Upgrades applied while fixing the original audit report: `zod` 3 → 4.6.7
(error details now map off `err.issues`), `nodemailer` 6 → 10.6.3, Prisma
6.19 → 7.10.1 (schema `url` moved to `prisma.config.ts`, client generated to
`src/generated/prisma`, runtime connects through `@prisma/adapter-pg`).
