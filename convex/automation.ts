/**
 * Write-backs from n8n. Internal only: reachable exclusively through the
 * signed HTTP routes in http.ts. Every write is idempotent on
 * `automationEvents.idempotencyKey`, so n8n retries never create duplicates.
 */
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { daysBetween, firstName, isOverdue } from "./lib/domain";
import { appError } from "./lib/errors";

/** A claimed-but-unreported reminder can be re-claimed after this long. */
export const REMINDER_LEASE_MS = 15 * 60_000;
const DETAIL_MAX = 500;
const OVERDUE_LIMIT = 500;

export function reminderKey(loanId: Id<"loans">, asOf: string) {
  return `reminder:${loanId}:${asOf}`;
}

async function findByKey(ctx: MutationCtx, idempotencyKey: string) {
  return ctx.db
    .query("automationEvents")
    .withIndex("by_key", (q) => q.eq("idempotencyKey", idempotencyKey))
    .unique();
}

// ---------------------------------------------------------------------------
// Workflow 2: overdue reminders
// ---------------------------------------------------------------------------

/**
 * Overdue loans as of `asOf`, minus the ones already reminded that day.
 * Only the fields a reminder needs: the borrower's first name and email,
 * the tool name and the due date. No lender data, no ids beyond the loan.
 */
export const overdueLoans = internalQuery({
  args: { asOf: v.string() },
  handler: async (ctx, { asOf }) => {
    const loans = await ctx.db
      .query("loans")
      .withIndex("by_status_end", (q) => q.eq("status", "approved").lt("endDate", asOf))
      .take(OVERDUE_LIMIT);

    const result = [];
    for (const loan of loans) {
      const key = reminderKey(loan._id, asOf);
      const existing = await ctx.db
        .query("automationEvents")
        .withIndex("by_key", (q) => q.eq("idempotencyKey", key))
        .unique();
      if (existing?.status === "sent") continue;

      const [tool, borrower] = await Promise.all([ctx.db.get(loan.toolId), ctx.db.get(loan.borrowerId)]);
      result.push({
        loanId: loan._id,
        reminderKey: key,
        toolName: tool?.name ?? "the tool",
        dueDate: loan.endDate,
        daysOverdue: daysBetween(loan.endDate, asOf),
        borrower: { firstName: firstName(borrower?.name ?? ""), email: borrower?.email ?? null },
      });
    }
    return result;
  },
});

/**
 * Claim a reminder before sending it. Returns `claimed: false` when it was
 * already sent, is being sent by another run (lease not expired), or the loan
 * is no longer overdue. A failed or stale claim can be claimed again.
 */
export const claimReminder = internalMutation({
  args: { reminderKey: v.string() },
  handler: async (ctx, { reminderKey: key }) => {
    const match = /^reminder:([^:]+):(\d{4}-\d{2}-\d{2})$/.exec(key);
    const loanId = match ? ctx.db.normalizeId("loans", match[1]) : null;
    if (!match || !loanId) throw appError("INVALID_INPUT", "Malformed reminderKey.");

    const loan = await ctx.db.get(loanId);
    if (!loan) throw appError("NOT_FOUND", "Loan not found.");
    if (!isOverdue(loan, match[2])) return { claimed: false, reason: "not_overdue" as const };

    const now = Date.now();
    const existing = await findByKey(ctx, key);
    if (existing?.status === "sent") return { claimed: false, reason: "already_sent" as const };
    if (existing?.status === "claimed" && now - existing.at < REMINDER_LEASE_MS) {
      return { claimed: false, reason: "in_progress" as const };
    }

    if (existing) {
      await ctx.db.patch(existing._id, { status: "claimed", at: now, attempts: existing.attempts + 1 });
    } else {
      await ctx.db.insert("automationEvents", {
        idempotencyKey: key,
        kind: "overdue_reminder",
        status: "claimed",
        loanId,
        at: now,
        attempts: 1,
      });
    }
    return { claimed: true, reason: null };
  },
});

export const recordReminderResult = internalMutation({
  args: {
    reminderKey: v.string(),
    status: v.union(v.literal("sent"), v.literal("failed")),
    channel: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, { reminderKey: key, status, channel, error }) => {
    const existing = await findByKey(ctx, key);
    if (!existing || existing.kind !== "overdue_reminder") {
      throw appError("NOT_FOUND", "Unknown reminderKey. Claim it first.");
    }
    // A retried "sent" write-back, or a late "failed" after a success: keep the success.
    if (existing.status === "sent") return { duplicate: true };
    await ctx.db.patch(existing._id, {
      status,
      at: Date.now(),
      channel: channel?.slice(0, 40),
      detail: error?.slice(0, DETAIL_MAX),
    });
    return { duplicate: false };
  },
});

// ---------------------------------------------------------------------------
// Workflow 1: request notifications
// ---------------------------------------------------------------------------

/**
 * Same claim-then-send pattern as reminders, keyed by the outbox eventId. It
 * makes n8n's dedupe durable: a webhook retried by the outbox (or replayed
 * inside the signature window) is acknowledged without notifying twice.
 */
export const claimNotification = internalMutation({
  args: { eventId: v.string() },
  handler: async (ctx, { eventId }) => {
    const outbox = await ctx.db
      .query("outbox")
      .withIndex("by_event", (q) => q.eq("eventId", eventId))
      .unique();
    if (!outbox) throw appError("NOT_FOUND", "Unknown eventId.");

    const key = `notify:${eventId}`;
    const now = Date.now();
    const existing = await findByKey(ctx, key);
    if (existing?.status === "sent") return { claimed: false, reason: "already_sent" as const };
    if (existing?.status === "claimed" && now - existing.at < REMINDER_LEASE_MS) {
      return { claimed: false, reason: "in_progress" as const };
    }
    if (existing) {
      await ctx.db.patch(existing._id, { status: "claimed", at: now, attempts: existing.attempts + 1 });
    } else {
      await ctx.db.insert("automationEvents", {
        idempotencyKey: key,
        kind: "request_notification",
        status: "claimed",
        loanId: outbox.loanId,
        at: now,
        attempts: 1,
      });
    }
    return { claimed: true, reason: null };
  },
});

export const recordNotificationResult = internalMutation({
  args: {
    eventId: v.string(),
    status: v.union(v.literal("sent"), v.literal("failed")),
    channel: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, { eventId, status, channel, error }) => {
    const outbox = await ctx.db
      .query("outbox")
      .withIndex("by_event", (q) => q.eq("eventId", eventId))
      .unique();
    if (!outbox) throw appError("NOT_FOUND", "Unknown eventId.");

    const key = `notify:${eventId}`;
    const existing = await findByKey(ctx, key);
    if (existing?.status === "sent") return { duplicate: true };

    const fields = {
      status,
      at: Date.now(),
      channel: channel?.slice(0, 40),
      detail: error?.slice(0, DETAIL_MAX),
    };
    if (existing) {
      // `attempts` counts claims (send attempts), so reporting a result doesn't bump it.
      await ctx.db.patch(existing._id, fields);
    } else {
      await ctx.db.insert("automationEvents", {
        ...fields,
        idempotencyKey: key,
        kind: "request_notification",
        loanId: outbox.loanId,
        attempts: 1,
      });
    }
    return { duplicate: false };
  },
});

// ---------------------------------------------------------------------------
// Workflow 3: error workflow
// ---------------------------------------------------------------------------

export const recordWorkflowError = internalMutation({
  args: {
    executionId: v.string(),
    workflow: v.string(),
    node: v.optional(v.string()),
    message: v.string(),
  },
  handler: async (ctx, { executionId, workflow, node, message }) => {
    const key = `error:${executionId}`;
    const existing = await findByKey(ctx, key);
    if (existing) return { duplicate: true };
    const detail = `${workflow}${node ? ` › ${node}` : ""}: ${message}`.slice(0, DETAIL_MAX);
    await ctx.db.insert("automationEvents", {
      idempotencyKey: key,
      kind: "workflow_error",
      status: "failed",
      at: Date.now(),
      detail,
      attempts: 1,
    });
    console.error(`[n8n] workflow error ${executionId}: ${detail}`);
    return { duplicate: false };
  },
});
