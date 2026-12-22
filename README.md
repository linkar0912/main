# Linkar

Documentation: [current runbooks and historical records](docs/README.md).

Owner operations: [setup only the owner can do](docs/owner-setup.md), [admin console runbook](docs/admin-console-operations.md) and [permanent deletion runbook](docs/admin-console-deletion-runbook.md).

Linkar is an India-first Instagram and Facebook Page automation MVP. It provides deterministic Instagram comment and inbound-DM replies plus public replies to top-level Facebook Page comments through Meta’s official APIs. There is no AI integration in this version.

## What is built

- Dashboard with demo mode and automation status controls.
- Guided builder for comment/DM keyword or any-message triggers.
- Optional keyword/media conditions.
- One private text reply (including optional URLs) for comment triggers; text, link, button, and image-card replies for genuine inbound DMs.
- Personalization tokens ({username}, {keyword}, {media}) in every outbound text.
- Timed follow-up nudges (up to two per DM flow) that respect opt-outs and Meta's 24-hour messaging window.
- Conversational lead forms: typed answers (email/phone/number validation), up to five questions, stop-word early exits.
- Smart keyword suggestions in the builder, drawn from the workspace's own automations plus proven staples.
- Win-back broadcast segments (quiet 7+ / 30+ days).
- Seven new India-first recipes: lead magnet, price-list responder, course FAQ, event registration, collab intake, giveaway entries, and offer follow-up.
- Current Instagram Business Login callback handling, webhook verification, inbound-only event normalization, BullMQ worker retries, and atomic execution claims.
- Facebook Page OAuth (new connections open once Meta has approved the permissions: `src/lib/facebook/availability.ts`) with an explicit Page picker, permission validation, read-only webhook health, loop prevention, reply-once enforcement, daily quotas, and public comment replies.
- A visual Reel/post campaign builder: a matched comment triggers a public reply and a private opening message with an opt-in prompt, then a single private link delivery. An optional check, off in new campaigns because Meta's spam rules speak against it, waits until the person follows the account. A participant activity view helps with diagnostics.
- Workspace-owner billing with Razorpay Subscriptions: monthly and annual Creator, Growth, and Agency plans, paid access that follows what Razorpay itself confirms, bigger plans at once and smaller ones after the paid period, and paid-through cancellation handling.
- AES-256-GCM encryption for stored Instagram and Facebook Page access tokens.
- Public privacy, terms, data deletion, and support pages for Meta App Review.
- Local demo mode when `DATABASE_URL` and `REDIS_URL` are omitted.

Out of scope: AI, unsolicited DMs sent purely because someone followed the account, scraping, bulk cold messaging, WhatsApp, publishing, and Linkar-issued GST invoices or credit notes.

## Local demo (no database or worker)

Signing up and signing in always go through Supabase Auth, so even the demo
needs a Supabase project. Create `.env.local` with:

```bash
NEXT_PUBLIC_SUPABASE_URL=...            # hosted project, or `supabase start`
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=...
```

For a fully local Auth server, install the Supabase CLI and run
`supabase start` (it uses `supabase/config.toml`; `supabase status` prints the
URL and keys, and confirmation mail lands in its local inbox at
http://127.0.0.1:54324). Then:

```bash
pnpm install
pnpm db:generate
pnpm dev
```

Leave `DATABASE_URL` and `REDIS_URL` unset; the dashboard uses sample data and
no worker is required. This is a local demonstration mode only and must never
be used for a public deployment - a production build refuses to start without
its database, Redis and Supabase unless `DEMO_MODE=1` is set explicitly.

## Persistent local stack

To exercise PostgreSQL, Valkey, migrations, and the worker on your machine:

```bash
cp .env.example .env
docker compose up -d
pnpm db:migrate
pnpm db:seed
pnpm dev
pnpm worker
```

`pnpm db:migrate` is Prisma's development migration command and is only for
this local workflow. Fill in the Supabase variables from the demo section
above in `.env` as well.

The compose file publishes Postgres and Valkey on `127.0.0.1` only, and
Valkey requires a password; `.env.example` already carries the matching
`DATABASE_URL`, `DIRECT_URL` and
`REDIS_URL=redis://:linkar-local-redis@localhost:6379/0`.

## Production deployment

Production runs on Dokploy. A push to `main` runs CI; only a green CI run
publishes an immutable GHCR image and promotes that exact commit through the
restricted release bridge, which applies the committed database migrations
first. Do not push `main` merely to store unfinished work. The release order,
verification, migration, rollback, and configuration procedures are in
[`ops/DOKPLOY_DEPLOYMENT.md`](ops/DOKPLOY_DEPLOYMENT.md).

Never use `pnpm db:migrate` or `pnpm db:seed` in production.

For a billing-enabled release, load the nine Razorpay credentials/Plan IDs into
the web and the worker environment and run the secret-safe configuration check
before deployment. It also asks Razorpay what the six plans cost and fails when
that is not what the pricing page shows (`--format-only` leaves this out):

```bash
pnpm preflight:billing
```

The exact deployment and webhook checks are documented in the Dokploy runbook.
Paid access follows what Razorpay itself says: a signed webhook, or Linkar
asking Razorpay after a checkout and in the worker's regular billing check. What
the browser reports is never enough.

Generate a token encryption key with:

```bash
openssl rand -hex 32
```

Put the result in `META_TOKEN_ENCRYPTION_KEY`. Never commit `.env` or any Meta secret.

Accounts are self-serve: anyone can create a workspace at `/signup` (email +
password), then connect an Instagram account or Facebook Page through the settings page.
Auth is handled by Supabase Auth (`NEXT_PUBLIC_SUPABASE_URL`,
`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`); email
confirmation and password-reset links route through `/auth/confirm`.
`AUTH_SESSION_SECRET` (32+ characters in production) signs OAuth `state`, the
owner console's cursors, and the rate-limit key HMAC - generate it with a
password manager or:

```bash
openssl rand -hex 32
```

Linkar claims each automation event before calling Meta. A successful or terminally failed delivery is persisted; a retryable failure releases the claim for BullMQ retry. If a worker loses power after Meta accepts a message but before the result is persisted, the claim remains `PROCESSING` so the system favors preventing a duplicate reply over blindly resending an ambiguous delivery.

## Verification

```bash
pnpm test
pnpm lint
pnpm build
pnpm test:e2e
```

`pnpm test:e2e` signs up a real account, runs `prisma migrate deploy` on an
exported `DIRECT_URL`/`DATABASE_URL`, and deletes the account afterwards, so it
refuses to run unless every database and Supabase URL the app would use
(including those in `.env.local`) is local - docker compose plus
`supabase start`. `E2E_ALLOW_REMOTE_DB=1` overrides that for a disposable
remote project; cleanup is then skipped. CI runs the suite against a local
Supabase stack and the production build.

## Production requirements

Production needs a public HTTPS deployment, a Supabase project (Postgres + Auth), Valkey, `APP_URL`/`NEXT_PUBLIC_APP_URL` set to the app origin, `PUBLIC_SITE_URL` set to the marketing origin, an `AUTH_SESSION_SECRET`, a Meta App ID and secret, a token encryption key, and the singleton worker running alongside the web application. `GET /api/health` publicly returns the status, the image commit and whether PostgreSQL and Valkey answer; with the `x-health-token: $HEALTH_DETAIL_TOKEN` header it adds the worker heartbeat and the configuration state, never connection details. It returns `503` when either configured dependency is unavailable or only one of PostgreSQL and Valkey is configured; a stale worker heartbeat turns `status` to `degraded` without failing the web container's healthcheck. Accounts are self-serve via `/signup`; each account gets its own isolated workspace.

`.env.production.example` is a variable-name checklist. Replace every
placeholder in Dokploy and never commit a populated production environment.
Do not publish PostgreSQL, Valkey, or worker health ports.

After the web service is public, verify its configured dependencies without
printing connection details:

```bash
curl --fail --show-error -H "x-health-token: $HEALTH_DETAIL_TOKEN" https://app.linkar.in/api/health
```

## Meta App Review

Follow [`docs/meta-app-review.md`](docs/meta-app-review.md) for the Meta dashboard configuration, environment values, reviewer test script, and submission checklist. The public review surfaces are:

- `/privacy`
- `/terms`
- `/data-deletion`
- `/support`
- `/api/meta/data-deletion`
- `/api/meta/oauth/callback`
- `/api/meta/webhook`

Actual App Review submission still requires the founder’s Meta developer account, real App ID/secret, public deployment, business/test accounts, and any Meta-requested verification or advanced access.

## Repository layout and generated output

- `app/`: Next.js pages, route handlers, and routing conventions
- `src/components/`: application and marketing UI
- `src/lib/`: domain logic, integrations, data access, and shared utilities
- `src/worker.ts`: background worker entry point
- `prisma/`: database schema and migration history
- `scripts/`: maintenance, validation, and build helpers
- `e2e/`: browser tests; unit tests live beside the code they exercise
- `public/`: current brand exports and application assets
- `docs/`: current guidance, release notes, audits, and archived design records
- `ops/` and `.github/`: deployment operations and CI workflows

Run `pnpm clean` to remove build output, test reports, browser test state,
review caches, and TypeScript incremental metadata. Rebuild before `pnpm start`.
The command preserves source, migrations, installed dependencies, environment
files, and editor configuration. Build and test outputs are ignored by Git
and excluded from the Docker build context.
