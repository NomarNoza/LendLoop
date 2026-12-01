/**
 * Convex -> n8n "request notification" delivery, via a transactional outbox.
 *
 * 1. A loan mutation calls `enqueueLoanEvent` in the same transaction as the
 *    status change, so an event exists if and only if the change committed.
 * 2. `deliver` (internal action) takes a short lease on the row
 *    (`beginAttempt`), signs the stored body and POSTs it to n8n.
 * 3. `recordAttempt` marks it sent, or schedules a retry with exponential
 *    backoff. After MAX_ATTEMPTS it is marked `failed` and shows up in the
 *    admin view (it never fails silently). Admins can re-queue it.
 * 4. Scheduled actions run at most once, so if `deliver` dies before step 3
 *    the row would sit in `pending` forever. The `sweep` cron re-queues any
 *    pending row whose lease or backoff has expired.
 *
 * n8n answers 2xx only when the notification was sent (or was already sent,
 * or is obsolete). "Another run is sending it right now" is a retryable 503,
 * so a crashed n8n run can't turn into a silently lost notification.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";
import { LIMITS, firstName, type LoanEventType } from "./lib/domain";
import { EVENT_ID_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, hmacSha256Hex, outboundStringToSign } from "./lib/hmac";

export const MAX_ATTEMPTS = LIMITS.maxDeliveryAttempts;
/** Delay before attempt N+1, in ms: 30s, 2m, 10m, 30m. */
export const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000];
const REQUEST_TIMEOUT_MS = 10_000;
/** How long one delivery attempt may take before the sweeper may retry it. */
export const ATTEMPT_LEASE_MS = 2 * 60_000;
const SWEEP_BATCH = 50;

/**
 * Payload sent to n8n: exactly what the notification step reads. No user or
 * loan ids, no tool description, nothing about the other party beyond the
 * tool name. `eventId` is the idempotency key for the whole pipeline.
 */
export type LoanEventPayload = {
  eventId: string;
  type: LoanEventType;
  loan: { startDate: string; endDate: string };
  tool: { name: string };
  recipient: { role: "lender" | "borrower"; firstName: string; email: string | null };
  reason?: string;
};

export async function enqueueLoanEvent(
  ctx: MutationCtx,
  loan: Doc<"loans">,
  type: LoanEventType,
  recipientRole: "lender" | "borrower",
  reason?: string,
) {
  const [tool, recipient] = await Promise.all([
    ctx.db.get(loan.toolId),
    ctx.db.get(recipientRole === "lender" ? loan.lenderId : loan.borrowerId),
  ]);
  if (!tool || !recipient) throw new Error(`enqueueLoanEvent: missing tool or recipient for ${loan._id}`);

  const eventId = crypto.randomUUID();
  const payload: LoanEventPayload = {
    eventId,
    type,
    loan: { startDate: loan.startDate, endDate: loan.endDate },
    tool: { name: tool.name },
    recipient: { role: recipientRole, firstName: firstName(recipient.name), email: recipient.email ?? null },
    ...(reason ? { reason } : {}),
  };

  const outboxId = await ctx.db.insert("outbox", {
    eventId,
    loanId: loan._id,
    type,
    body: JSON.stringify(payload),
    status: "pending",
    attempts: 0,
    nextAttemptAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.notifications.deliver, { outboxId });
  return eventId;
}

/**
 * Claims the row for one attempt. Returns null when it is not due (already
 * sent, failed, or another attempt holds the lease), which makes duplicate
 * schedules from the sweeper harmless.
 */
export const beginAttempt = internalMutation({
  args: { outboxId: v.id("outbox") },
  handler: async (ctx, { outboxId }) => {
    const row = await ctx.db.get(outboxId);
    const now = Date.now();
    if (!row || row.status !== "pending" || (row.nextAttemptAt ?? 0) > now) return null;
    await ctx.db.patch(outboxId, { nextAttemptAt: now + ATTEMPT_LEASE_MS });
    return { eventId: row.eventId, body: row.body };
  },
});

export const deliver = internalAction({
  args: { outboxId: v.id("outbox") },
  handler: async (ctx, { outboxId }) => {
    const row = await ctx.runMutation(internal.notifications.beginAttempt, { outboxId });
    if (!row) return;

    const url = process.env.N8N_LOAN_EVENTS_URL;
    const secret = process.env.N8N_INBOUND_SECRET;
    if (!url || !secret) {
      await ctx.runMutation(internal.notifications.recordAttempt, {
        outboxId,
        ok: false,
        error: "N8N_LOAN_EVENTS_URL or N8N_INBOUND_SECRET is not set on this Convex deployment",
      });
      return;
    }

    let error: string | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = await hmacSha256Hex(secret, outboundStringToSign(timestamp, row.body));
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TIMESTAMP_HEADER]: timestamp,
          [SIGNATURE_HEADER]: `sha256=${signature}`,
          [EVENT_ID_HEADER]: row.eventId,
        },
        body: row.body,
        signal: controller.signal,
      });
      if (!res.ok) error = `n8n responded HTTP ${res.status}`;
    } catch (e) {
      error = e instanceof Error ? `${e.name}: ${e.message}` : "network error";
    } finally {
      clearTimeout(timer);
    }

    await ctx.runMutation(internal.notifications.recordAttempt, {
      outboxId,
      ok: error === undefined,
      error,
    });
  },
});

export const recordAttempt = internalMutation({
  args: { outboxId: v.id("outbox"), ok: v.boolean(), error: v.optional(v.string()) },
  handler: async (ctx, { outboxId, ok, error }) => {
    const row = await ctx.db.get(outboxId);
    if (!row || row.status !== "pending") return;
    const attempts = row.attempts + 1;

    if (ok) {
      await ctx.db.patch(outboxId, { status: "sent", attempts, sentAt: Date.now(), lastError: undefined, nextAttemptAt: undefined });
      return;
    }

    const lastError = (error ?? "unknown error").slice(0, 300);
    if (attempts >= MAX_ATTEMPTS) {
      await ctx.db.patch(outboxId, { status: "failed", attempts, lastError, nextAttemptAt: undefined });
      console.error(`[outbox] event ${row.eventId} failed permanently after ${attempts} attempts: ${lastError}`);
      return;
    }

    const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    await ctx.db.patch(outboxId, { attempts, lastError, nextAttemptAt: Date.now() + delay });
    await ctx.scheduler.runAfter(delay, internal.notifications.deliver, { outboxId });
  },
});

/** Cron safety net: re-queue pending deliveries whose lease or backoff expired. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const pending = await ctx.db
      .query("outbox")
      .withIndex("by_status", (q) => q.eq("status", "pending"))
      .take(SWEEP_BATCH * 4);
    const due = pending.filter((o) => (o.nextAttemptAt ?? 0) <= now).slice(0, SWEEP_BATCH);
    for (const row of due) {
      await ctx.scheduler.runAfter(0, internal.notifications.deliver, { outboxId: row._id });
    }
    return { requeued: due.length };
  },
});

/** Shared by the admin "retry" button. */
export async function requeue(ctx: MutationCtx, outboxId: Id<"outbox">) {
  await ctx.db.patch(outboxId, { status: "pending", attempts: 0, lastError: undefined, nextAttemptAt: Date.now() });
  await ctx.scheduler.runAfter(0, internal.notifications.deliver, { outboxId });
}
