/**
 * Convex -> n8n "request notification" delivery, via a transactional outbox.
 *
 * 1. A loan mutation calls `enqueueLoanEvent` in the same transaction as the
 *    status change, so an event exists if and only if the change committed.
 * 2. `deliver` (internal action) takes a lease on the row (`beginAttempt`),
 *    which counts the attempt, assigns it a generation and builds the payload
 *    from current data (so a retry uses the recipient's current email).
 * 3. It POSTs the signed payload to n8n and requires the workflow's JSON
 *    acknowledgement: `{ ok: true }`, optionally with `skipped` set to
 *    "already_sent" or "superseded". Any other answer, including a stray
 *    HTTP 200 from a misconfigured URL, is a failed attempt.
 * 4. `recordAttempt` marks it sent, or schedules a retry with exponential
 *    backoff. Only the generation holding the lease can record a failure; a
 *    confirmed delivery from any generation wins. After MAX_ATTEMPTS the row
 *    is `failed` and shows in the admin view. Admins can re-queue it.
 * 5. Scheduled actions run at most once, so the `sweep` cron re-queues any
 *    pending row whose lease or backoff expired (e.g. the action died).
 *    Because attempts are counted when the lease is taken, a delivery that
 *    keeps crashing still ends up `failed` instead of looping forever.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";
import { LIMITS, publicNameOf, type LoanEventType } from "./lib/domain";
import { EVENT_ID_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, hmacSha256Hex, outboundStringToSign } from "./lib/hmac";

export const MAX_ATTEMPTS = LIMITS.maxDeliveryAttempts;
/** Delay before attempt N+1, in ms: 30s, 2m, 10m, 30m. */
export const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000];
const REQUEST_TIMEOUT_MS = 10_000;
/** How long one delivery attempt may take before the sweeper may retry it. */
export const ATTEMPT_LEASE_MS = 2 * 60_000;
const SWEEP_BATCH = 50;
const ACK_SKIPS = new Set(["already_sent", "superseded"]);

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
  const eventId = crypto.randomUUID();
  const outboxId = await ctx.db.insert("outbox", {
    eventId,
    loanId: loan._id,
    type,
    recipientRole,
    ...(reason ? { reason } : {}),
    status: "pending",
    attempts: 0,
    nextAttemptAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.notifications.deliver, { outboxId });
  return eventId;
}

/**
 * Leases the row for one attempt and returns the payload to send, or null
 * when it is not due (already sent, failed, or another attempt holds the
 * lease). That makes duplicate schedules from the sweeper harmless.
 */
export const beginAttempt = internalMutation({
  args: { outboxId: v.id("outbox") },
  handler: async (ctx, { outboxId }) => {
    const row = await ctx.db.get(outboxId);
    const now = Date.now();
    if (!row || row.status !== "pending" || (row.nextAttemptAt ?? 0) > now) return null;
    if (row.attempts >= MAX_ATTEMPTS) {
      await ctx.db.patch(outboxId, {
        status: "failed",
        nextAttemptAt: undefined,
        lastError: row.lastError ?? "delivery attempts kept crashing before they could report a result",
      });
      return null;
    }

    const loan = await ctx.db.get(row.loanId);
    const [tool, recipient] = loan
      ? await Promise.all([
          ctx.db.get(loan.toolId),
          ctx.db.get(row.recipientRole === "lender" ? loan.lenderId : loan.borrowerId),
        ])
      : [null, null];
    if (!loan || !tool || !recipient) {
      await ctx.db.patch(outboxId, { status: "failed", nextAttemptAt: undefined, lastError: "loan, tool or recipient no longer exists" });
      return null;
    }

    const generation = row.attempts + 1;
    await ctx.db.patch(outboxId, { attempts: generation, generation, nextAttemptAt: now + ATTEMPT_LEASE_MS });

    const payload: LoanEventPayload = {
      eventId: row.eventId,
      type: row.type,
      loan: { startDate: loan.startDate, endDate: loan.endDate },
      tool: { name: tool.name },
      recipient: { role: row.recipientRole, firstName: publicNameOf(recipient), email: recipient.email ?? null },
      ...(row.reason ? { reason: row.reason } : {}),
    };
    return { eventId: row.eventId, body: JSON.stringify(payload), generation };
  },
});

/** True only for the acknowledgement WF1 sends after it delivered, or decided it must not deliver. */
export function isWorkflowAck(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const ack = value as { ok?: unknown; skipped?: unknown };
  return ack.ok === true && (ack.skipped === undefined || (typeof ack.skipped === "string" && ACK_SKIPS.has(ack.skipped)));
}

export const deliver = internalAction({
  args: { outboxId: v.id("outbox") },
  handler: async (ctx, { outboxId }) => {
    const attempt = await ctx.runMutation(internal.notifications.beginAttempt, { outboxId });
    if (!attempt) return;

    const url = process.env.N8N_LOAN_EVENTS_URL;
    const secret = process.env.N8N_INBOUND_SECRET;
    if (!url || !secret) {
      await ctx.runMutation(internal.notifications.recordAttempt, {
        outboxId,
        generation: attempt.generation,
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
      const signature = await hmacSha256Hex(secret, outboundStringToSign(timestamp, attempt.body));
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TIMESTAMP_HEADER]: timestamp,
          [SIGNATURE_HEADER]: `sha256=${signature}`,
          [EVENT_ID_HEADER]: attempt.eventId,
        },
        body: attempt.body,
        signal: controller.signal,
      });
      if (!res.ok) {
        error = `n8n responded HTTP ${res.status}`;
      } else {
        let ack: unknown = null;
        try {
          ack = await res.json();
        } catch {
          // not JSON: handled below
        }
        if (!isWorkflowAck(ack)) error = "n8n responded 2xx without the workflow's acknowledgement (wrong URL?)";
      }
    } catch (e) {
      error = e instanceof Error ? `${e.name}: ${e.message}` : "network error";
    } finally {
      clearTimeout(timer);
    }

    await ctx.runMutation(internal.notifications.recordAttempt, {
      outboxId,
      generation: attempt.generation,
      ok: error === undefined,
      error,
    });
  },
});

export const recordAttempt = internalMutation({
  args: { outboxId: v.id("outbox"), generation: v.number(), ok: v.boolean(), error: v.optional(v.string()) },
  handler: async (ctx, { outboxId, generation, ok, error }) => {
    const row = await ctx.db.get(outboxId);
    if (!row || row.status === "sent") return;

    if (ok) {
      // A confirmed delivery wins, whichever attempt confirmed it.
      await ctx.db.patch(outboxId, { status: "sent", sentAt: Date.now(), lastError: undefined, nextAttemptAt: undefined });
      return;
    }
    // Only the attempt holding the lease may record a failure.
    if (row.status !== "pending" || row.generation !== generation) return;

    const lastError = (error ?? "unknown error").slice(0, 300);
    if (row.attempts >= MAX_ATTEMPTS) {
      await ctx.db.patch(outboxId, { status: "failed", lastError, nextAttemptAt: undefined });
      console.error(`[outbox] event ${row.eventId} failed permanently after ${row.attempts} attempts: ${lastError}`);
      return;
    }

    const delay = BACKOFF_MS[Math.min(row.attempts - 1, BACKOFF_MS.length - 1)];
    await ctx.db.patch(outboxId, { lastError, nextAttemptAt: Date.now() + delay });
    await ctx.scheduler.runAfter(delay, internal.notifications.deliver, { outboxId });
  },
});

/** Cron safety net: re-queue pending deliveries whose lease or backoff expired. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const due = await ctx.db
      .query("outbox")
      .withIndex("by_status_next", (q) => q.eq("status", "pending").lte("nextAttemptAt", Date.now()))
      .take(SWEEP_BATCH);
    for (const row of due) {
      await ctx.scheduler.runAfter(0, internal.notifications.deliver, { outboxId: row._id });
    }
    return { requeued: due.length };
  },
});

/** Shared by the admin "retry" button. */
export async function requeue(ctx: MutationCtx, outboxId: Id<"outbox">) {
  await ctx.db.patch(outboxId, {
    status: "pending",
    attempts: 0,
    generation: undefined,
    lastError: undefined,
    nextAttemptAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.notifications.deliver, { outboxId });
}
