# Owner setup

What only the owner can do, because it happens in the owner's accounts. Most
important first, with one exception: do the first step of section 15 right after
section 1, because without it the worker cannot follow payments. Every section
stands alone and ends with a check. Sections 3, 10, 14 and 15 change settings in
Dokploy, so do them together: each deploy of the Compose restarts Valkey, and
replies wait about a minute.

Reach Dokploy with `ssh -N -L 3999:localhost:3000 root@<host>`, then open
`http://localhost:3999`. Anything marked **secret** belongs in a password
manager and in the place named here, never in this repository or a chat.

## 1. Open every page encrypted

Cloudflare → `linkar.in` → **SSL/TLS** → **Edge Certificates** → turn on
**Always Use HTTPS**.

Check: each host answers 301 with an `https://` address.

```sh
for host in linkar.in app.linkar.in admin.linkar.in; do curl -sI "http://$host/" | grep -iE '^(HTTP|location)'; done
```

## 2. Backups

**Look first.** Supabase → **Database** → **Backups**. A paid plan makes a copy
every day and keeps seven (Pro) or fourteen (Team). The free plan makes none: if
the list is empty, move the project to Pro today.

**Then add a copy that does not depend on Supabase.** `ops/backup` makes one
encrypted copy a night on the server and keeps fourteen days. The server can
only lock copies, not open them.

On your Mac, in the repository:

```sh
brew install gnupg postgresql@17
gpg --quick-generate-key 'Linkar backups' default default never   # choose a long passphrase
gpg --armor --export 'Linkar backups' > public-key.asc
gpg --armor --export-secret-keys 'Linkar backups' > private-key.asc
ssh root@<host> 'apt install -y postgresql-client-17 gpg && install -d -m 700 /etc/linkar-backup'
scp public-key.asc root@<host>:/etc/linkar-backup/
scp ops/backup/linkar-backup.sh root@<host>:/usr/local/sbin/linkar-backup
scp ops/backup/linkar-backup.service ops/backup/linkar-backup.timer root@<host>:/etc/systemd/system/
```

Put `private-key.asc` and its passphrase in your password manager (**secret**),
then delete the file. Without them nobody can open a copy, you included.

On the server, write `/etc/linkar-backup/database.conf` (**secret**) with the
values from Supabase → **Connect** → **Session pooler**:

```ini
[linkar]
host=<host>.pooler.supabase.com
port=5432
dbname=postgres
user=postgres.<project ref>
password=<database password>
sslmode=require
```

Then:

```sh
chmod 600 /etc/linkar-backup/* && chmod 755 /usr/local/sbin/linkar-backup
linkar-backup                                          # the first copy, now
systemctl daemon-reload && systemctl enable --now linkar-backup.timer
systemctl list-timers linkar-backup.timer              # shows the next night
```

Check: restore one, on your Mac. It ends with "This copy can be restored" and
the number of workspaces and accounts. Repeat it every three months.

```sh
copy=linkar-$(date -u +%Y%m%d).dump.gpg
scp "root@<host>:/var/backups/linkar/$copy" . && sh ops/backup/restore-test.sh "$copy"; rm "$copy"
```

Once copies are made, add to netcup's paragraph in
`app/service-providers/page.tsx`: "They also keep encrypted copies of the
database for fourteen days." Using a copy for real is in the
[deployment runbook](../ops/DOKPLOY_DEPLOYMENT.md#database-recovery).

## 3. Email

After the December 2026 release, so that you are not told about old problems.
One sender carries the team invitations, the emails automations promise to
leads, the warnings to customers and the alerts to you.

1. [Resend](https://resend.com) → **Domains** → **Add Domain** → `linkar.in`,
   any region. Copy its three records to Cloudflare → **DNS** → **Records**: an
   MX and a TXT named `send`, and a TXT named `resend._domainkey`. Your Zoho
   mailbox is not touched. Leave receiving off in Resend: it would take over
   your incoming mail.
2. When Resend says **Verified**: **API keys** → create one with **Sending
   access** for `linkar.in` only (**secret**). The free plan stops at 100 emails a
   day, and Resend does not send the rest later. Take the paid plan before
   customers count on emails to their leads.
3. In Zoho, make `alerts@linkar.in` an alias of your mailbox, so answers reach you.
4. Dokploy, in **both** places, because the website and the worker each send:
   Linkar Web → **Environment**, and Linkar Production → **Environment**. Add,
   save, then **Deploy** both.

   ```
   EMAIL_API_KEY=<the key>
   EMAIL_FROM=Linkar <alerts@linkar.in>
   PLATFORM_ALERT_EMAILS=<your address, or several with commas>
   ```

5. Sign-up and password emails are sent by Supabase, not by this key. Supabase →
   **Authentication** → **Emails** → **SMTP Settings** must have custom SMTP on:
   its own sender is for tests, writes only to your team and stops at two emails
   an hour. If it is off: host `smtp.resend.com`, port `465`, username `resend`,
   password a second Resend key, sender `no-reply@linkar.in`. That starts at 30
   emails an hour for all customers together: raise it under **Authentication** →
   **Rate Limits**, for example to 200. Then add "the sign-up and password reset
   emails" to Resend's paragraph in `app/service-providers/page.tsx`, and take
   them out of Supabase's.

Check the worker has them: `docker exec linkar-production-dkirew-worker-1 printenv EMAIL_FROM PLATFORM_ALERT_EMAILS`
prints both. If not, add the three names under `worker:` → `environment:` in the
Compose file, for example `EMAIL_API_KEY: ${EMAIL_API_KEY}`.

Then one of each kind, all to be seen as **Delivered** under Resend → **Emails**:

- **Invitation:** Settings → Team, invite a second address of yours.
- **Email to a lead:** run an automation that asks for an email address and
  sends something, from a second Instagram account.
- **Alert to you:** admin console → **Service health** → **Pause queue** on **Bulk
  sends** (reason "email test"). An email comes within ten minutes. **Resume
  queue** sends another. Broadcasts and emails to leads wait in between.
- **Sign-up and password:** create an account with a new address, then reset its
  password.

Warnings to customers use the same sender and need a real limit to be reached,
so they cannot be tried out.

## 4. Know when Linkar is down

An outside service asks every few minutes and writes to you. These are the names
in [Better Stack](https://betterstack.com); others have the same.

1. **Monitors** → **Create monitor**. URL `https://app.linkar.in/api/health`,
   alert when **URL doesn't contain keyword**, keyword `"status":"ok"`. In the
   advanced settings add the request header `x-health-token` with the value of
   `HEALTH_DETAIL_TOKEN` from Linkar Web's environment (**secret**). This one
   monitor covers the website, the database, Valkey and the worker. Without the
   header it cannot see a stopped worker.
2. A second monitor for `https://linkar.in/`.
3. **Heartbeats** → **Create heartbeat**, every day, with three hours of grace,
   for the backup. Put its address in `/etc/linkar-backup/ping-url` on the server
   and run `linkar-backup` once.
4. Send alerts to your phone as well as by email, and try the service's test alert.

If a monitor gets 403, Cloudflare is turning it away: allow the service's
addresses under **Security** → **Security rules**.

GitHub checks a few times a day whether the website and the worker run the same
release. To hear about a failed check: GitHub → your **Settings** →
**Notifications** → **Actions** → email, only failed workflows. For Slack, add
an incoming webhook as the repository secret `ALERT_WEBHOOK_URL`.

## 5. Make the repository and the images private

What was public may have been copied, so treat it as read. Do this on a quiet
day, in this order: the server must be able to download before the images are
private.

1. **Billing.** Private repositories pay for every run. The free plan includes
   12 dollars a month, about 2,000 minutes; when they are used up and no payment
   method is saved, runs stop, **and releases with them**. GitHub → **Settings** →
   **Billing and licensing**: save a payment method and set a budget. The
   scheduled check uses about 180 of those minutes, CI the rest.
2. **Repository** → **Settings** → **Danger Zone** → **Change visibility** →
   private.
3. **A key for the server.** Your **Settings** → **Developer settings** →
   **Personal access tokens** → **Tokens (classic)** → scope `read:packages` only
   (**secret**). A release fails on the day it expires, so note the date.
4. **Server:** `docker login ghcr.io -u <GitHub user>` as root, with that key as
   the password. The worker and the migrations download with it.
5. **Dokploy** → Linkar Web → **General** → **Docker**: the same user name and
   key, then **Save**. The website downloads with it.
6. **Images.** GitHub does not let a public image become private again, so make
   it anew: repository → **Packages** → `main` → **Package settings** → **Delete
   this package**, then at once **Actions** → **Build production container** →
   the latest run → **Re-run all jobs**. It builds and releases the same commit
   under the same name. Until it is done there is nothing to download: do not
   restart the server. Older versions are gone, so a rollback reaches back only
   to builds made from now on.

Check: the package page says **Private**, the run is green, and
`docker pull ghcr.io/<owner>/main:main` fails on a computer that is not signed in.

Also, private or not:

- **Settings** → **Advanced Security** → **Dependabot alerts** → **Enable**.
- **Settings** → **Rules** → **Rulesets** → **New branch ruleset**: status
  **Active**, target the default branch, tick **Restrict deletions** and **Block
  force pushes**. A private repository needs GitHub Pro for this.

## 6. Business details

Indian law and Razorpay expect a shop to name its owner. Fill in
`src/lib/legal-entity.ts`: `proprietorName`, `address`, `city`, `phone` (with
+91), the grievance officer's `name`, `designation` and `email`, and
`jurisdictionCity`. Use what Razorpay has. Add `gstin` only if the business is
registered for GST. Then set `LEGAL_ENTITY_COMPLETE` to `true`.

Check: `pnpm exec vitest run src/lib/legal-entity.test.ts` passes, and after the
release `/contact` shows everything.

## 7. Stop others from writing as linkar.in

1. **Sign Zoho's mail.** Zoho Mail Admin Console → **Domains** → `linkar.in` →
   **Email Configuration** → **DKIM** → **Add**, selector `zoho`. Put the TXT
   record it shows in Cloudflare, then **Verify**.
2. **Watch.** Cloudflare → `linkar.in` → **Email** → **DMARC Management** →
   **Enable**. It adds the record `_dmarc` with `p=none` and shows who sends as
   linkar.in.
3. **After two weeks**, when Zoho and Resend pass every time, change `p=none` to
   `p=quarantine`. **Two weeks later**, change it to `p=reject`.

Check: `dig +short TXT _dmarc.linkar.in`. Finish section 3 before `p=quarantine`,
or Linkar's own emails end up in spam as well.

## 8. Cloudflare: pictures, email addresses and AI assistants

1. **Caching** → **Cache Rules** → **Create rule**. When **URI Path** *starts
   with* `/_next/image`, then **Eligible for cache**, Edge TTL **Use
   cache-control header if present**. Pictures then come from a server near the
   visitor.
2. **Rules** → **Transform Rules** → modify request header, for the same path:
   set `Accept` to `image/webp,*/*`, so that everyone shares one copy.
3. **Security** → **Settings** → **Email Address Obfuscation** → **Off**. It
   breaks the support address for visitors without JavaScript.
4. **AI Crawl Control** → **Security** → **Crawlers**: **Allow** the assistants
   that may quote Linkar, such as GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot,
   Claude-User and PerplexityBot. `robots.txt` lets them in, but Cloudflare can
   still turn them away.

Leave the pages themselves uncached. After a release, a kept page would ask for
files that no longer exist.

Check: the second of two requests says `HIT`, and the last command prints 0.

```sh
picture="https://linkar.in$(curl -s https://linkar.in/ | grep -o '/_next/image?url=[^" ]*' | head -1 | sed 's/&amp;/\&/g')"
curl -so /dev/null "$picture"; curl -sI "$picture" | grep -i cf-cache-status
curl -s https://linkar.in/contact | grep -c email-protection
```

`curl -s https://linkar.in/cdn-cgi/trace | grep colo` names the Cloudflare site
that answered you. From India, `BOM`, `DEL`, `MAA`, `BLR`, `HYD` or `CCU` is near. If it
is always a site abroad, ask Cloudflare: that depends on the plan and on your
internet provider, and nothing in Linkar changes it.

## 9. Database limits

Supabase → **Database** → **Settings** → **Connection pooling**: the pool size
must be 15 or more, because the worker now uses ten connections.

In the SQL editor, `select rolconfig from pg_roles where rolname = 'postgres';`
should show nothing about `statement_timeout`, or two minutes. If it shows more
or 0: `alter role postgres set statement_timeout = '2min';`.

## 10. Server

1. **Restart**, at a quiet hour: `ssh root@<host> reboot`. Security updates are
   waiting for it. Linkar and TrackParcel are away for a few minutes. Meta sends
   missed events again for up to 36 hours. Check with `docker ps` on the server
   and `pnpm monitor:production` on your Mac.
2. **A memory limit for Valkey.** Dokploy → Linkar Production → the Compose file →
   `valkey` → add `--maxmemory 384mb --maxmemory-policy noeviction` to its
   `command` (in a list: four separate strings) → **Deploy**. Its container has
   512 MB. With the limit a very long queue refuses new work instead of crashing.
3. **Old settings.** In both environments, delete the names that start with
   `OWNER_` or `POSTGRES_`, and the old one that holds a commit number. The app
   no longer reads them. Search the Compose file for each name first, and keep
   `PLATFORM_OWNER_USER_IDS`: it looks similar and is in use.
4. **A second copy of the website**, once customers pay for it: Linkar Web →
   **Advanced** → **Replicas** 2. A crash or a release then goes unnoticed. The
   worker must stay at one.

## 11. Failed jobs

Admin console → **Service health** → **Review failed jobs** on each queue. Eight
were left over in December: two Instagram events and six checks after a
hand-typed reply. They are too old to answer: select them and discard them. New
ones deserve a look; retry once the cause is gone. Messages that Meta refused are
under **Records** → **Message deliveries**.

## 12. Faster replies

The server is in Germany and the database in Singapore. That distance is most of
the waiting time, and only moving one of them removes it. The two ways, with
their risk and downtime, are in the
[performance runbook](performance-runbook.md#the-server-and-the-database-are-far-apart).

## 13. See how many visitors reach the sign-up page

Google Analytics → **Admin** → **Data display** → **Events** → **Create event**.
Name it `signup_page_view`, turn on **Mark as key event**, choose **Create
without code**, take the event `page_view`, enter the URL
`https://app.linkar.in/signup`, then **Create**.

Check: open the sign-up page in a private window and accept the cookies if you
are asked. Within a few minutes the event is listed under **Reports** →
**Realtime**.

It counts visits, not accounts, and only visitors who allow analytics. The
accounts themselves are in the admin console under **Users**, each with the day
the person joined.

## 14. Count sign-ins per visitor

Optional. Supabase limits sign-ins by address, and the only address it sees is
Linkar's server, so everybody shares one limit. With this it counts each visitor.

1. Supabase → **Project Settings** → **API Keys** → **Secret keys** → create one
   (**secret**, it starts with `sb_secret_`).
2. Dokploy → Linkar Web → **Environment**: add
   `SUPABASE_IP_FORWARDING_KEY=<the key>`, then **Deploy**.
3. Supabase → **Authentication** → **Rate Limits** → turn on **Enable IP address
   forwarding**. Steps 2 and 3 belong together: one alone changes nothing.

Check: sign out and in again. Then add to Supabase's paragraph in
`app/service-providers/page.tsx`: "It receives your IP address when you sign in
or sign up."

## 15. Razorpay

1. **The worker needs it too.** Copy every `RAZORPAY_…` line (**secret**) from
   Linkar Web's environment to the Compose's, check in the Compose file that the
   `worker` service gets them, then **Deploy**. The worker looks for payments
   whose notice got lost and ends the payments of a deleted customer. Without
   the lines, **Service health** says "Razorpay is not configured".
2. **Notices.** Razorpay → **Accounts & Settings** → **Webhooks**:
   `https://app.linkar.in/api/razorpay/webhook` is switched on, with every event
   that starts with `subscription.`.
3. **Prices and keys.** In the Linkar Web container run `node scripts/verify-billing-config.mjs`.
   It asks Razorpay what each plan costs and compares that with the pricing page.
   The worker has its own copy of the keys, so run it in the worker's container
   too: `WORKER_HEALTH_URL=http://worker:3001/health node scripts/verify-billing-config.mjs`.
4. **Old subscriptions, once.** Razorpay → **Subscriptions**: search for the ID of
   each active one in the admin console under **Workspaces**. One without a
   workspace should not be charged any more: cancel it, and refund what came
   after the customer left. The other way round, **Service health** names
   subscriptions that Razorpay does not know. Either the keys are not the live
   ones, or somebody bought with test keys: then open the workspace and choose
   **Stop the subscription**.
5. **UPI and netbanking.** Razorpay → **Subscriptions** → **Settings** shows which
   payment methods are on. Linkar's pages name only cards until you have seen a
   subscription paid another way. Then add it to `paymentFacts` in
   `src/components/marketing/pricing-page.tsx` and to `app/llms.txt/route.ts`.
6. **GST.** The site says that prices include "applicable GST". If the business is
   not registered for GST, take that out: search the code for `applicable GST` and
   `valueAddedTaxIncluded`. If it is registered, ask your accountant who writes the
   invoices; Linkar does not.

Check: buy the smallest plan yourself (₹199), look at **Payments** on that
workspace's page in the admin console, then cancel.

**Questions only a test account can answer.** Razorpay's documentation leaves
them open. Linkar is built for either answer, but the answers decide what the
site can promise. Use Razorpay's test mode with its own keys and plans on a local
copy of Linkar, never on the live site. Try the plan changes before any test
charge: afterwards Razorpay refuses them in test mode.

- Pay with an Indian test card, then choose a bigger plan. If Razorpay refuses,
  Linkar offers to start it with a new payment.
- Choose a smaller plan. Billing must still show the plan you have, and the day it
  changes.
- Close Razorpay's window without paying, then choose another plan. It must open
  at once.
- Let a renewal fail (**Charge this now** → failure). Billing must name the day
  paid features end.
- Cancel, then delete the workspace in the admin console. The deletion must finish.
- Look through the log for `Razorpay refused a request` with `refusal: "other"`:
  that is a wording Linkar does not know yet (`REFUSALS` in
  `src/lib/billing/razorpay-client.ts`).

## 16. Stop a flood before it reaches the server

Optional. Linkar refuses a visitor who opens very many links or keeps trying to
sign in, but every request still costs the server a little. Cloudflare can stop
them earlier. Its free plan has room for one such rule.

Cloudflare → `linkar.in` → **Security** → **Security rules** → **Create rule** →
**Rate limiting rules**:

1. When **URI Path** *starts with* `/r/`, **or** *starts with* `/api/t/`, **or**
   *starts with* `/api/auth/`.
2. With the same characteristics: **IP**. When rate exceeds: 200 requests in 10
   seconds. Many phones share one address, so do not go much lower.
3. Then **Block** for 10 seconds, and **Deploy**.

Check: this counts some `429` beside the `404`. Ten seconds later links open
again for you.

```sh
seq 600 | xargs -P 50 -I{} curl -so /dev/null -w '%{http_code}\n' https://app.linkar.in/r/no-such-link | sort | uniq -c
```

Sign-up has a simple check against programs, but no captcha. If made-up accounts
appear under **Users**, ask a developer for one: it needs a Cloudflare Turnstile
key pair (one half is **secret**) and a small change in the app.
