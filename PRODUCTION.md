# What I'd change to run LendLoop in production

The take-home is built to be correct and safe from day one. These are the changes I'd make before real neighbors use it, roughly in priority order.

## Secrets and keys
- **Use a secrets manager** (Doppler, AWS Secrets Manager, 1Password) as the source of truth for Clerk, Convex and n8n values, injected at deploy time. Nothing stays in hand-copied `.env` files.
- **Rotate the HMAC secrets without downtime.** Accept a *list* of secrets on the verifying side (`current,previous`), sign with the current one, and drop the previous after a rotation window. Add a key id header (`X-LendLoop-Key-Id`) so the verifier knows which secret to try.
- **Get n8n secrets out of `$env`.**
  - Use n8n's External Secrets (Vault, AWS or GCP) or credentials, and set `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`, so workflow editors can't read the container environment.
  - Alternatively, move the signing into a tiny internal signing service, or into a custom n8n node with its own credential type.

## n8n
- **Run n8n in queue mode:** Postgres instead of SQLite, Redis, separate main, worker and webhook processes, and external task runners. That gives horizontal scaling and a webhook path that survives worker restarts.
- **Pin and upgrade deliberately.** Pin the image digest, track n8n release notes, and test workflows in staging before upgrading.
- **Keep workflows in git.** Use n8n source control (or a CI job that imports `n8n/workflows/*.json`) so production always matches the repo, and run a secret-scan check on every export.
- **Put n8n behind HTTPS** on a private network or an allowlist. Expose only `/webhook/*`, and keep the editor behind SSO.
- **Use a real channel:** transactional email with a verified domain, SPF/DKIM/DMARC, and an unsubscribe and notification-preference page. Pick a provider whose send API enforces an idempotency key (pass the message key), or keep the claim-then-record pattern the mock mailbox uses. Respect quiet hours for reminders.

## Reliability and observability
- **Alert on the signals that matter:**
  - outbox rows `failed`, or `pending` older than N minutes;
  - `workflow_error` events;
  - "WF2 didn't run today" (a dead-man's switch such as Healthchecks.io pinged at the end of the run).
- **Structured logs and tracing.** Ship Convex and n8n logs to one place (Axiom, Datadog), correlated by `eventId` and `reminderKey`. Add a dashboard for delivery latency and failure rate.
- **Sweep stuck deliveries.** A Convex cron re-queues stuck `pending` rows. The scheduler already retries, so this is a safety net for anything unexpected.
- **Separate dev, staging and prod** for Clerk, Convex and n8n, with their own secrets. Run `convex deploy` from CI after lint, typecheck and tests pass.

## Security hardening
- **Rate limits** on mutations (requests per user per hour) with `@convex-dev/rate-limiter`, and on the n8n webhook at the proxy.
- **Abuse controls:** report a listing, block a user, and require a verified email before listing or requesting. Clerk's bot protection on sign-up.
- **Audit log:** an append-only `auditLog` table for admin actions (removals, Trusted Lender changes, role grants), shown in the admin panel.
- **Admin roles through a reviewed path.** Keep the CLI-only grant, or move it to Clerk organization roles with SSO for admins, and require two admins for role changes.
- **Security headers and CSP** for the Next.js app (`frame-ancestors`, strict `connect-src` to Clerk and Convex), plus dependency scanning (Dependabot or `pnpm audit` in CI).

## Data and privacy
- **Retention.** Prune `outbox` bodies once they're `sent` (keep metadata only), expire `automationEvents` after N months, and keep n8n's execution pruning (already 14 days). Payloads are minimal, but they still contain an email address.
- **Account deletion (GDPR/CCPA).** Handle Clerk's `user.deleted` webhook (verified with Svix) to anonymize the user while keeping loan history consistent ("Former neighbor").
- **Backups.** Enable Convex scheduled backups and test a restore.

## Product
- **Time zones:** store a per-user time zone and compute "today" and the reminder time locally, instead of UTC.
- **Pagination** for the lists, and search by name.
- **Pickup coordination:** messages per loan, and photos of the tool's condition at pickup and return, to resolve "it came back broken" disputes.
- **Trusted Lender from data:** suggest it automatically from on-time returns, instead of only by admin decision.
