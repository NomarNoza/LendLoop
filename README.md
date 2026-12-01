# LendLoop

> Borrow what you need. Lend what you don't.

A neighborhood tool-lending board. Neighbors list tools, request to borrow them for a date range, and the owner approves, declines and marks them returned. n8n handles notifications and daily overdue reminders, and every message between Convex and n8n is signed.

**Stack:** Next.js 16 (App Router) · Clerk · Convex · n8n (self-hosted, Docker) · TypeScript · Tailwind + shadcn/ui · Vitest + convex-test

---

## Contents

1. [What's in the box](#whats-in-the-box)
2. [Architecture](#architecture)
3. [Local setup](#local-setup)
4. [Environment variables](#environment-variables)
5. [Roles and access control](#roles-and-access-control)
6. [The n8n integration](#the-n8n-integration)
7. [Security and data minimization](#security-and-data-minimization)
8. [Tests](#tests)
9. [Project structure](#project-structure)
10. [Known limitations](#known-limitations)

Production notes are in [PRODUCTION.md](./PRODUCTION.md).

---

## What's in the box

| Area | What you get |
|---|---|
| Public page | Tagline, a read-only list of tools available today (**name and category only**), and a "Sign in to lend or borrow" button wired to Clerk. |
| Browse | All tools with availability ("Available", "On loan · due Dec 4", upcoming bookings), filterable by category. Request a loan for a date range from the card. |
| My listings | Create, edit and delete your tools. Shows the pending-request count. |
| My requests | What you asked to borrow, with its status and a Cancel button while pending. |
| Incoming requests | Approve or decline, then mark as returned. Grouped into *Waiting for you*, *Lent out and upcoming* and *History*. |
| Admin | All loans (filter by status or overdue), remove any listing, mark Trusted Lenders, and an **Automation health** panel with failed deliveries (with Retry), failed reminders and failed n8n runs. |
| Activity (bonus) | Each loan shows its latest automation event, e.g. "Reminder sent to you 2 days ago" or "Notification sent 3 hours ago". |

Workflow rules enforced by the backend:
- You can't borrow your own tool, request dates in the past, or request more than 30 days.
- You can have one pending request per tool.
- Approving checks for overlap with approved loans and auto-declines competing requests for the same dates (each borrower is notified).
- A tool that is out on loan or has an upcoming approved booking can't be deleted by its owner.
- Deleting a listing cancels its pending requests.

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Next.js App Router UI]
  end
  UI -- Clerk session --> Clerk[(Clerk)]
  UI -- "queries/mutations + Clerk JWT" --> CVX
  subgraph CVX[Convex]
    FN[Functions<br/>RBAC wrappers] --> DB[(Tables)]
    FN -- same transaction --> OB[(outbox)]
    OB --> ACT[deliver action<br/>retries + backoff]
    HTTP[HTTP actions<br/>/n8n/*] --> DB
  end
  ACT -- "signed webhook (HMAC)" --> N1
  subgraph N8N[n8n · Docker]
    N1[WF1 Loan event notifications]
    N2[WF2 Overdue reminders<br/>daily 09:00 UTC]
    N3[WF3 Error handler]
  end
  N1 -- "signed claim / result" --> HTTP
  N2 -- "signed fetch / claim / result" --> HTTP
  N3 -- "signed error report" --> HTTP
  N1 -. on failure .-> N3
  N2 -. on failure .-> N3
```

- **Next.js** renders the UI. Pages under `app/(app)` are client components that talk to Convex directly over its reactive client, so lists update live when someone else approves or returns something. `proxy.ts` (Next 16's name for middleware) redirects signed-out visitors as a UX nicety. It isn't the security boundary.
- **Clerk** handles sign-in. Convex verifies Clerk's JWT (the `convex` audience) on every call, see `convex/auth.config.ts`.
- **Convex** owns all data and every business rule. Roles live in the `users` table.
- **n8n** runs the automations. Convex never calls a notification channel directly: it emits events, and n8n decides how to deliver them.

### Data model (`convex/schema.ts`)

| Table | Purpose |
|---|---|
| `users` | Clerk identity → profile, `role: "admin" \| "user"`, `trustedLender` |
| `tools` | Listings. Soft-deleted (`removedAt`) so loan history stays intact. |
| `loans` | Requests and loans: `pending → approved \| declined \| cancelled`, then `approved → returned`. *Overdue* is derived (`approved` and `endDate < today`), never stored. |
| `outbox` | Transactional outbox for Convex → n8n webhooks: exact signed body, attempts, last error |
| `automationEvents` | What n8n reported back (notifications, reminders, workflow errors), unique per `idempotencyKey` |

Dates are calendar dates (`YYYY-MM-DD`, UTC), so they compare as strings and Convex, n8n and the browser agree on what "today" is.

---

## Local setup

Prerequisites: **Node 20+**, **pnpm**, **Docker Desktop**, and a free **Clerk** account. A Convex account is optional, because Convex can run a local backend.

### 1. Install

```bash
pnpm install
```

### 2. Convex

```bash
pnpm dev:convex        # = npx convex dev
```

The first run asks where to deploy. Pick either:
- **a local deployment** (no account; backend on `127.0.0.1:3210`, HTTP actions on `:3211`). n8n in Docker can reach it directly, so you don't need a tunnel.
- **a cloud dev deployment** (needs a Convex login). Convex then can't reach `localhost:5678`; see the tunnel note in step 5.

It writes `CONVEX_DEPLOYMENT`, `NEXT_PUBLIC_CONVEX_URL` and `NEXT_PUBLIC_CONVEX_SITE_URL` to `.env.local`. Keep this terminal running. The local backend only lives while `convex dev` runs.

### 3. Clerk

1. Create an application in the [Clerk dashboard](https://dashboard.clerk.com).
2. Enable the Convex integration (**Configure → Integrations → Convex**). This creates the `convex` JWT template. Copy the **Frontend API URL**.
3. Copy the API keys into `.env.local` (see `.env.example`):
   ```
   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_...
   CLERK_SECRET_KEY=sk_test_...
   ```
4. Tell Convex which issuer to trust:
   ```bash
   npx convex env set CLERK_JWT_ISSUER_DOMAIN https://<your-app>.clerk.accounts.dev
   ```

### 4. Generate the integration secrets

```bash
cp .env.n8n.example .env.n8n
# Generate three values, one per variable:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Fill `N8N_ENCRYPTION_KEY`, `LENDLOOP_N8N_INBOUND_SECRET` and `LENDLOOP_CONVEX_INBOUND_SECRET` in `.env.n8n`, then give Convex the matching two:

```bash
npx convex env set N8N_INBOUND_SECRET    <same as LENDLOOP_N8N_INBOUND_SECRET>
npx convex env set CONVEX_INBOUND_SECRET <same as LENDLOOP_CONVEX_INBOUND_SECRET>
npx convex env set N8N_LOAN_EVENTS_URL   http://localhost:5678/webhook/lendloop/loan-events
```

For a **cloud** Convex deployment, set `LENDLOOP_CONVEX_SITE_URL` in `.env.n8n` to your `https://<name>.convex.site` URL instead of `http://host.docker.internal:3211`.

### 5. n8n

```bash
docker compose up -d                      # n8n 3.4.1 on http://localhost:5678
docker compose exec n8n n8n import:workflow --separate --input=/workflows
docker compose exec n8n n8n publish:workflow --id=lendloopErrors01
docker compose exec n8n n8n publish:workflow --id=lendloopNotify01
docker compose exec n8n n8n publish:workflow --id=lendloopOverdue1
```

(Git Bash on Windows: prefix with `MSYS_NO_PATHCONV=1`.) Open http://localhost:5678 and create the owner account to inspect the workflows and their executions. You can also import the three files from `n8n/workflows/` through the UI and publish them there.

**Convex cloud + local n8n:** run `docker compose --profile tunnel up -d`, read the public URL with `docker compose logs tunnel`, and set `N8N_LOAN_EVENTS_URL` to `https://<random>.trycloudflare.com/webhook/lendloop/loan-events`.

### 6. Run the app

```bash
pnpm dev               # http://localhost:3000
```

Sign in once. Then make yourself an admin and load demo data:

```bash
npx convex run users:setRole '{"email":"you@example.com","role":"admin"}'
npx convex run seed:demo '{"borrowerEmail":"you@example.com"}'
```

The seed adds three neighbors (one Trusted Lender), eight tools, and a mix of loans. It also gives you one **overdue** loan and one **pending request** on a listing of your own.

### 7. See the automations work

- **Request notification:** request a tool or approve a request. `docker compose logs -f n8n` prints the mock notification, and the loan shows "Notification sent just now".
- **Overdue reminders:** trigger the daily workflow now:
  ```bash
  docker compose exec -e N8N_RUNNERS_BROKER_PORT=5690 n8n n8n execute --id=lendloopOverdue1
  ```
  Your overdue loan shows "Reminder sent to you just now". Run it again and nothing is sent, because it's idempotent.
- **Failure path:** stop n8n (`docker compose stop n8n`) and approve something. The admin panel shows the delivery retrying, then failed after 5 attempts with a **Retry** button.

---

## Environment variables

| Variable | Where it lives | Purpose |
|---|---|---|
| `CONVEX_DEPLOYMENT`, `NEXT_PUBLIC_CONVEX_URL`, `NEXT_PUBLIC_CONVEX_SITE_URL` | `.env.local` (written by `convex dev`) | Which Convex deployment the app talks to |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | `.env.local` | Clerk |
| `CLERK_JWT_ISSUER_DOMAIN` | Convex env | Issuer whose JWTs Convex accepts |
| `N8N_LOAN_EVENTS_URL` | Convex env | Webhook URL of workflow 1 |
| `N8N_INBOUND_SECRET` | Convex env | Signs Convex → n8n webhooks |
| `CONVEX_INBOUND_SECRET` | Convex env | Verifies n8n → Convex requests |
| `N8N_ENCRYPTION_KEY` | `.env.n8n` | Encrypts n8n's credential store |
| `LENDLOOP_CONVEX_SITE_URL` | `.env.n8n` | Base URL of Convex HTTP actions |
| `LENDLOOP_N8N_INBOUND_SECRET` | `.env.n8n` | Same value as `N8N_INBOUND_SECRET` |
| `LENDLOOP_CONVEX_INBOUND_SECRET` | `.env.n8n` | Same value as `CONVEX_INBOUND_SECRET` |

`.env*` is git-ignored except the two `*.example` templates. The workflow JSON reads secrets with `$env.*` at runtime and contains none.

---

## Roles and access control

**Every rule is enforced inside Convex functions.** The UI only hides buttons you can't use.

`convex/lib/functions.ts` is the single place allowed to import Convex's raw `query`/`mutation` builders. It exports wrappers that resolve the caller from the verified Clerk JWT and fail closed:

| Wrapper | Who can call it |
|---|---|
| `publicQuery` | anyone (only `tools.publicCatalog` and `users.me`) |
| `identityMutation` | any Clerk-authenticated caller (only `users.store`) |
| `userQuery` / `userMutation` | signed-in user with a profile → `ctx.viewer` |
| `adminQuery` / `adminMutation` | `ctx.viewer.role === "admin"` |

An ESLint rule (`no-restricted-imports` in `eslint.config.mjs`) fails the build if any other file in `convex/` imports `query`, `mutation` or `action` directly. Every public endpoint therefore declares its access level, and a forgotten check is a lint error rather than a silent hole. Ownership rules ("only the lender can approve") sit next to the business logic and use small helpers (`assertOwner`, `assertLoanParticipantOrAdmin`).

| Action | Visitor | User | Admin |
|---|:-:|:-:|:-:|
| See available tools (name + category) | ✅ | ✅ | ✅ |
| See full list, owners' first names, availability | | ✅ | ✅ |
| List a tool / edit or delete own tool | | ✅ | ✅ |
| Remove **any** listing | | | ✅ |
| Request a loan (not own tool) / cancel own pending request | | ✅ | ✅ |
| Approve, decline, mark returned | | own tools only | own tools only |
| See a loan's activity | | if lender or borrower | ✅ |
| View all loans, automation health, retry deliveries | | | ✅ |
| Mark a Trusted Lender | | | ✅ |
| Grant the admin role | | | CLI only |

- **Admin bootstrap.** `users:setRole` is an `internalMutation`, so it can only be called from the Convex CLI or dashboard, never from a browser. `users.store` takes no arguments, so a client can't ask for a role.
- **Admins don't approve loans on someone else's behalf.** Moderation (removing a listing) is separate from the lender's own decisions.
- **Concurrency.** Convex mutations are serializable transactions. Two lenders' approvals, or an approval racing a cancellation, can't both win: one re-runs and hits the state check.

---

## The n8n integration

Three workflows, exported in `n8n/workflows/`:

| File | Trigger | What it does |
|---|---|---|
| `01-loan-event-notifications.json` | Webhook `POST /webhook/lendloop/loan-events` | Verifies the signature, claims the event in Convex, notifies the recipient, reports the result |
| `02-overdue-reminders.json` | Schedule, daily 09:00 UTC (plus a manual trigger) | Fetches overdue loans, then claims, sends and reports each reminder |
| `03-error-handler.json` | Error Trigger (set as the error workflow of 1 and 2) | Reports the failed run to Convex (shown to admins) and raises an alert |

### Request notification (Convex → n8n)

```mermaid
sequenceDiagram
  participant M as Loan mutation
  participant O as outbox (Convex)
  participant A as deliver action
  participant W as n8n WF1
  participant H as Convex HTTP actions
  M->>O: insert event (same transaction as status change)
  M->>A: schedule
  A->>W: POST body + X-LendLoop-Timestamp + X-LendLoop-Signature
  W->>W: verify HMAC over raw body, 5 min window (else 401)
  W->>H: POST /n8n/notifications/claim {eventId} (signed)
  alt already sent / in flight
    H-->>W: claimed=false
    W-->>A: 200 (skipped)
  else claimed
    W->>W: compose + send (mock channel)
    W->>H: POST /n8n/notifications/result {eventId, sent|failed}
    W-->>A: 200 (or 502 if sending failed)
  end
  A->>O: sent, or retry with backoff (30s, 2m, 10m, 30m) up to 5 tries, then failed
```

### Overdue reminders (n8n → Convex)

```mermaid
sequenceDiagram
  participant S as n8n WF2 (daily)
  participant H as Convex HTTP actions
  S->>H: GET /n8n/overdue-loans (signed)
  H-->>S: [{loanId, reminderKey, toolName, dueDate, daysOverdue, borrower{firstName,email}}]
  loop each loan
    S->>H: POST /n8n/reminders/claim {reminderKey}
    alt claimed
      S->>S: compose + send reminder
      S->>H: POST /n8n/reminders/result {reminderKey, sent|failed}
    else already sent today / in flight / returned meanwhile
      S->>S: skip
    end
  end
```

### Reliability decisions

- **Transactional outbox.** The event row is written in the same Convex transaction as the status change. A notification exists if and only if the change committed, and a crash between "save" and "call n8n" can't lose it.
- **Retries on both sides.** The Convex outbox retries with exponential backoff (5 attempts). n8n HTTP nodes retry 3 times (3s apart). WF1 replies 2xx only after the work and the write-back are done, so any failure inside n8n makes Convex retry.
- **Idempotency: claim, then send, then report.** Each reminder has a key, `reminder:<loanId>:<YYYY-MM-DD>`, and each notification has `notify:<eventId>`. n8n claims the key in Convex before sending:
  - If it's already sent, the claim returns `already_sent`.
  - If it's being sent right now, the claim returns `in_progress`. This is a 15-minute lease, so a crashed run can be picked up later.
  - If the loan was returned in the meantime, the claim returns `not_overdue`.

  Result write-backs are upserts on the same key, and a late `failed` never overwrites a `sent`. Retries, re-runs and replays therefore can't duplicate reminders or records, and **re-running a workflow is always safe**.
- **Nothing fails silently.**
  - A delivery that exhausts its retries is marked `failed` and listed in Admin → Automation health with a Retry button.
  - Failed sends are written back as `failed`.
  - Any n8n run that errors triggers WF3, which records it in Convex (idempotent per execution id) and alerts.
  - n8n keeps failed executions for 14 days.
- **Fail closed.** If a secret is missing, Convex answers `503`, n8n throws, and unsigned or stale requests get `401`. The rejection reason is logged and never returned.

### Swapping the mock channel

The "Send notification (mock)" and "Send reminder (mock)" Code nodes log the message (`docker compose logs n8n`) and keep it in the execution data. To go live, replace each with an Email (SMTP), Slack or Discord node that uses an **n8n credential**. Keep the node's *On Error → Continue (using error output)*, so failures still get written back as `failed`.

---

## Security and data minimization

**Signing, in both directions.** HMAC-SHA256 with a separate secret per direction, so leaking one doesn't let an attacker forge the other side.

| Direction | String to sign | Why |
|---|---|---|
| Convex → n8n | `${timestamp}.${rawBody}` | Single endpoint. The body carries `eventId` and `type`. |
| n8n → Convex | `${timestamp}.${METHOD}.${path}.${rawBody}` | Several endpoints. Binding method and path stops a signature for `/claim` from being replayed on `/result`. |

Verification checks the timestamp first (±5 minutes) and then the signature, in constant time (`crypto.subtle.verify` in Convex, `crypto.timingSafeEqual` in n8n). n8n verifies against the **raw** request body (the Webhook's *Raw Body* option), not re-serialized JSON. Replays inside the window are harmless because every write is idempotent.

**Secrets.**
- They're kept in `.env.local`, Convex deployment env and `.env.n8n`, all git-ignored. The exported workflow JSON reads them via `$env` and contains none.
- Before committing, the exports were scanned for the actual secret values.
- n8n's port is bound to `127.0.0.1`.

**What each party sees.**

| Data | Who gets it |
|---|---|
| Visitors (public catalog) | Tool **name and category** only, and only tools available today. No ids, owners, descriptions or dates. |
| Other signed-in users | A lender's **first name** and Trusted badge. Never an email or a full name. Borrowers likewise see only the lender's first name. |
| n8n, request notification | `eventId`, `type`, loan id, status and dates, tool name, and the recipient's role, first name and email. No Clerk ids, internal user ids, tool descriptions, or anything about the other party. |
| n8n, overdue reminders | Loan id, reminder key, tool name, due date, days overdue, and the borrower's first name and email. No lender data. |
| Admins | Full names and emails, because moderating requires them. |
| Write-backs from n8n | Status, channel and a truncated error (≤300 chars). Request bodies are capped at 16 KB. |

**Other measures.**
- All function arguments are validated by Convex validators. User text is trimmed and length-limited on the server, and the UI limits only mirror it.
- Errors users can trigger are `ConvexError`s with a stable code and a human message. Unexpected errors are redacted by Convex in production.
- Internal functions (outbox delivery, automation write-backs, seed, role changes) can't be called from the browser at all.

---

## Tests

```bash
pnpm test        # vitest + convex-test: 32 tests
pnpm typecheck
pnpm lint
```

| File | Covers |
|---|---|
| `tests/rbac.test.ts` | Every row of the permission matrix: visitors, owners vs strangers, lender-only actions, borrower-only cancel, admin-only functions, CLI-only role grant, public catalog exposes only name + category, no emails leak |
| `tests/loans.test.ts` | Date validation, state machine (no double decisions, return only when approved), overlap and auto-decline, availability, category filter, outbox payload is minimal |
| `tests/automation.test.ts` | Unsigned / wrong secret / stale / path-replayed requests are rejected, fail-closed without secret, body validation, overdue payload shape, claim + result idempotency, lease expiry, returned-before-reminder, signed outbound webhook verifiable by n8n's algorithm, 5 retries then visible failure then admin retry, error workflow dedupe |

The n8n side was also tested end to end against a local Convex backend with n8n 3.4.1: valid events, a tampered signature, a stale timestamp, an unknown event (which triggered the error workflow), and the overdue workflow run twice to confirm the second run sends nothing.

---

## Project structure

```
app/
  page.tsx                 public landing (static shell + live public catalog)
  (app)/                   signed-in area: tools, me/{listings,requests,incoming}, admin
components/                UI (shadcn/ui on Base UI) and domain components
convex/
  schema.ts                tables and indexes
  lib/functions.ts         RBAC wrappers (the only raw query/mutation import)
  lib/hmac.ts              signing/verification shared by both directions
  lib/domain.ts            enums, limits, date helpers (shared with the UI)
  users.ts tools.ts loans.ts admin.ts
  notifications.ts         outbox + signed delivery with retries
  automation.ts            idempotent write-backs used by n8n
  http.ts                  signed HTTP endpoints for n8n
  seed.ts                  demo data (internal)
n8n/workflows/             exported workflows (no secrets)
docker-compose.yml         n8n (+ optional cloudflared tunnel)
proxy.ts                   Clerk middleware (UX redirect only)
tests/                     Vitest + convex-test
```

---

## Known limitations

- **"Today" is the UTC date.** Close to midnight a user in UTC−8 sees tomorrow's date as the earliest start. A per-user timezone would fix it.
- **The notification channel is a mock.** It's designed to be swapped, see [above](#swapping-the-mock-channel).
- **Listing pages cap at 100–200 rows.** That's plenty for a neighborhood. Pagination would be next.
- **n8n reads the HMAC secrets through `$env`.** This requires `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, which lets anyone who can edit workflows on that n8n instance read its environment. That's fine for a single-owner instance. See [PRODUCTION.md](./PRODUCTION.md) for the hardened setup.
- **Ownership is fixed.** There's no in-app chat or pickup coordination, and no transferring a listing to someone else.
