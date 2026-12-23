# Performance runbook

How Linkar keeps screen loads fast, what to check before blaming the stack,
and where the real latency budget goes. The short version: page speed here is
a data-fetching architecture question, not a framework or language question.

## Measure the right thing

Never judge screen speed on `next dev`. Dev mode compiles every route on
first visit and ships unminified, double-rendered (StrictMode) React. Always
benchmark the production build:

```sh
pnpm build && pnpm start
curl -o /dev/null -w 'TTFB: %{time_starttransfer}s\n' http://localhost:3000/dashboard
```

Reference numbers from a local production build: static marketing pages render
in 2-10ms TTFB. Anything slower than that has a data or network cause, not a
rendering cause.

## The server and the database are far apart

This is the biggest delay left. The web app and the worker run in Germany, the
Postgres database in Singapore (`ap-southeast-1`). Every query crosses that
distance and back, about 165 ms, and one reply or one screen needs several in a
row. On 22 December 2026 half of all first replies took more than 3.8 seconds
and one in ten more than 4.7, about 85% of it spent waiting for the database. No
code change removes this. Next to each other, a round trip takes 1 to 2 ms.

Measure it from the server, never from a laptop:

```sh
time node -e "require('net').connect(6543, 'aws-0-ap-southeast-1.pooler.supabase.com').on('connect', function(){ this.end(); })"
```

There are two ways to bring them together. **Move the server** unless something
speaks against Singapore: it leaves the data alone, it can be undone, and people
in India are nearer to Singapore too, so every page gets faster for them.

| | Move the server to Singapore | Move the database to Europe |
|---|---|---|
| How | Set up a second server there with the same Dokploy setup and settings, and try the web app on it while its worker is off. Then, at a quiet hour: stop the old web app and worker, copy Valkey's data (it holds the reminders still to be sent), start everything on the new server and point the Cloudflare Tunnel at it. | A new Supabase project in Frankfurt, because a project cannot change its region. Stop Linkar, copy the data and the accounts, set up sign-in again (Google, Facebook, SMTP, redirect addresses), change the address and every key in both environments and in the image build, start Linkar. |
| Downtime | Minutes, for the change-over. Meta sends missed events again for up to 36 hours. | As long as the copy and the checks take: plan an evening. Meta sends missed events again here too. Everyone has to sign in again. |
| Risk | Low. The data stays where it is, and the old server is still there to go back to. Never run two workers at once. | High. Accounts and data move, and once customers use the new database there is no way back without losing what they did since. Practise the copy first. |
| Cost | A server in Singapore, and the old one until you are sure. TrackParcel shares the present server and needs its own decision. | A second Supabase project while both exist. |

With either move, `/privacy`, `/service-providers` and `/data-processing` must
name the new country on the same day.

## Architecture: where the time used to go, and what fixed it

1. **Persistent shell.** `app/(app)/layout.tsx` mounts `<AppShell>` once per
   session. Screens no longer render their own shell, so navigation swaps
   only the page content and never refetches the sidebar bootstrap.
2. **Server-rendered first paint.** `app/(app)/dashboard/page.tsx` and
   `app/(app)/automations/(sections)/page.tsx` are async Server Components
   that fetch via the repository in one parallel batch and pass `initial*`
   props to the client screens. The screens seed their client caches
   (`seedWorkspaceData`, `seedAutomations`) so post-hydration fetches resolve
   from cache. Follow this pattern when adding a heavy screen.
3. **Session validation costs one parallel lookup.** `getSessionAccessSnapshot`
   replaced the serial membership-then-access-state query pair.
   `getRequestSession()` (React `cache()`) lets a layout and its page share
   one validation per RSC render. Route handlers use `getValidatedSession()`
   as before.
4. **Client caches are stale-while-revalidate.** `workspace-data.ts` serves
   confirmed data instantly (fresh for two minutes) and refreshes in the
   background. Never block render on a refetch; never bypass the cache with a
   raw `fetch` from a screen.

## Keeping the bundles lean

- **Stylesheets.** Public pages (marketing, legal, auth) load `app/public.css`,
  the subset of `app/globals.css` they can use; the app, owner console and
  onboarding layouts load the full `globals.css`. After editing `globals.css`,
  run `pnpm css:public` - a unit test fails while `public.css` is stale.
- **Server-only packages.** zod, Prisma, ioredis and BullMQ must never reach a
  client component (`src/lib/client-bundle.test.ts` enforces it). Keep shared
  constants and labels in a zod-free module and the schemas next to the route
  that validates.
- **On-demand UI.** Anything rendered only after a click (command palette,
  template picker) is imported with `next/dynamic`.
- Measure First Load JS per route from `.next/diagnostics/route-bundle-stats.json`
  after `pnpm build`; Next 16 no longer prints sizes in the build output.

## Finding a genuinely slow query

The schema already indexes the hot paths (workspaceId composites on
Automation, AutomationParticipant, AutomationContact, OutboundDelivery,
WebhookEvent, and friends; userId on WorkspaceMember). If a screen is still
slow after the architecture rules above:

1. Read the `measureServerOperation` timings in the server logs - every
   repository call on the critical paths is wrapped, so the slow operation
   shows up by name (e.g. `workspace.bootstrap.repository`).
2. Reproduce the query with `EXPLAIN ANALYZE` against the production pooler.
3. Add a composite index matching the actual `WHERE`/`ORDER BY` shape, via a
   normal `prisma migrate dev` migration. Prefer extending an existing index
   over adding a parallel one.
4. If a list query is unbounded, cap it with cursor pagination (the inbox
   cursor pattern) rather than an index.
