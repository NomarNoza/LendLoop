/**
 * Write-backs from n8n. Internal only: reachable exclusively through the
 * signed HTTP routes in http.ts.
 *
 * Both workflows use the same protocol per message (a reminder, or a loan
 * notification):
 *
 *   claim(key, runId)          -> { claimed, claimToken } | { claimed: false, reason }
 *   send                       (in n8n, with `key` as the channel's idempotency key)
 *   result(key, claimToken, sent|failed)
 *
 * - `key` is unique per message (`reminder:<loanId>:<day>`, `notify:<eventId>`),
 *   so retries and re-runs never create a second record.
 * - A claim is a 15-minute lease. Repeating a claim with the same `runId` (an
 *   n8n HTTP retry after a lost response) gets the same lease back instead of
 *   being told to skip.
 * - A "failed" result only counts if it carries the current claim's token, so
 *   a late report from an expired run can't cancel a newer run's lease.
 *   A "sent" result always counts: the message went out, never resend it.
 */
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { daysBetween, firstName, isOverdue, toIsoDate, type AutomationKind, type LoanEventType, type LoanStatus } from "./lib/domain";
import { appError } from "./lib/errors";

export const LEASE_MS = 15 * 60_000;
const DETAIL_MAX = 500;
const OVERDUE_PAGE = 100;

export function reminderKey(loanId: Id<"loans">, asOf: string) {
  return `reminder:${loanId}:${asOf}`;
}

async function findByKey(ctx: MutationCtx, idempotencyKey: string) {
  return ctx.db
    .query("automationEvents")
    .withIndex("by_key", (q) => q.eq("idempotencyKey", idempotencyKey))
    .unique();
}

type ClaimResult =
  | { claimed: true; claimToken: string; reason: null }
  | { claimed: false; reason: "already_sent" | "in_progress" | "not_overdue" | "stale_date" | "superseded" };

async function claim(
  ctx: MutationCtx,
  key: string,
  runId: string,
  fresh: { kind: AutomationKind; loanId: Id<"loans"> },
): Promise<ClaimResult> {
  const now = Date.now();
  const existing = await findByKey(ctx, key);
  if (existing?.status === "sent") return { claimed: false, reason: "already_sent" };
  if (existing?.status === "claimed") {
    if (existing.claimedBy === runId && existing.claimToken) {
      return { claimed: true, claimToken: existing.claimToken, reason: null };
    }
    if (now - existing.at < LEASE_MS) return { claimed: false, reason: "in_progress" };
  }

  const attempts = (existing?.attempts ?? 0) + 1;
  const claimToken = `${runId}#${attempts}`;
  const lease = { status: "claimed" as const, at: now, attempts, claimedBy: runId, claimToken };
  if (existing) await ctx.db.patch(existing._id, lease);
  else await ctx.db.insert("automationEvents", { idempotencyKey: key, ...fresh, ...lease });
  return { claimed: true, claimToken, reason: null };
}

async function recordResult(
  ctx: MutationCtx,
  key: string,
  kind: AutomationKind,
  r: { status: "sent" | "failed"; claimToken: string; channel?: string; error?: string },
) {
  const existing = await findByKey(ctx, key);
  if (!existing || existing.kind !== kind) throw appError("NOT_FOUND", "Unknown key. Claim it first.");
  if (existing.status === "sent") return { duplicate: true, ignored: null };
  if (r.status === "failed" && existing.claimToken !== r.claimToken) {
    return { duplicate: false, ignored: "stale_claim" as const };
  }
  await ctx.db.patch(existing._id, {
    status: r.status,
    at: Date.now(),
    channel: r.channel?.slice(0, 40),
    detail: r.error?.slice(0, DETAIL_MAX),
  });
  return { duplicate: false, ignored: null };
}

const vResult = {
  status: v.union(v.literal("sent"), v.literal("failed")),
  claimToken: v.string(),
  channel: v.optional(v.string()),
  error: v.optional(v.string()),
};

// ---------------------------------------------------------------------------
// Workflow 2: overdue reminders
// ---------------------------------------------------------------------------

/**
 * One page of overdue loans as of `asOf`, minus the ones already reminded that
 * day. Paginated by cursor over the index, so a page that is entirely
 * "already reminded" still advances, and no loan can be starved by the others.
 * Only the fields a reminder needs: borrower first name and email, tool name,
 * due date. No lender data.
 */
export const overdueLoans = internalQuery({
  args: { asOf: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { asOf, paginationOpts }) => {
    const page = await ctx.db
      .query("loans")
      .withIndex("by_status_end", (q) => q.eq("status", "approved").lt("endDate", asOf))
      .paginate({ ...paginationOpts, numItems: Math.min(paginationOpts.numItems, OVERDUE_PAGE) });

    const loans = [];
    for (const loan of page.page) {
      const key = reminderKey(loan._id, asOf);
      const existing = await ctx.db
        .query("automationEvents")
        .withIndex("by_key", (q) => q.eq("idempotencyKey", key))
        .unique();
      if (existing?.status === "sent") continue;

      const [tool, borrower] = await Promise.all([ctx.db.get(loan.toolId), ctx.db.get(loan.borrowerId)]);
      loans.push({
        loanId: loan._id,
        reminderKey: key,
        toolName: tool?.name ?? "the tool",
        dueDate: loan.endDate,
        daysOverdue: daysBetween(loan.endDate, asOf),
        borrower: { firstName: firstName(borrower?.name ?? ""), email: borrower?.email ?? null },
      });
    }
    return { loans, cursor: page.continueCursor, isDone: page.isDone };
  },
});

export const claimReminder = internalMutation({
  args: { reminderKey: v.string(), runId: v.string() },
  handler: async (ctx, { reminderKey: key, runId }) => {
    const match = /^reminder:([^:]+):(\d{4}-\d{2}-\d{2})$/.exec(key);
    const loanId = match ? ctx.db.normalizeId("loans", match[1]) : null;
    if (!match || !loanId) throw appError("INVALID_INPUT", "Malformed reminderKey.");

    // The day comes from the server, never from the key: a run that crosses
    // midnight (or a forged future key) can't claim a reminder for another day.
    if (match[2] !== toIsoDate(Date.now())) return { claimed: false, reason: "stale_date" as const };

    const loan = await ctx.db.get(loanId);
    if (!loan) throw appError("NOT_FOUND", "Loan not found.");
    if (!isOverdue(loan, match[2])) return { claimed: false, reason: "not_overdue" as const };

    return claim(ctx, key, runId, { kind: "overdue_reminder", loanId });
  },
});

export const recordReminderResult = internalMutation({
  args: { reminderKey: v.string(), ...vResult },
  handler: async (ctx, { reminderKey: key, ...result }) => recordResult(ctx, key, "overdue_reminder", result),
});

// ---------------------------------------------------------------------------
// Workflow 1: request notifications
// ---------------------------------------------------------------------------

/** The loan status each event announces. If the loan moved on, the message is obsolete. */
const ANNOUNCES: Record<LoanEventType, LoanStatus> = {
  "loan.requested": "pending",
  "loan.approved": "approved",
  "loan.declined": "declined",
  "loan.cancelled": "cancelled",
  "loan.returned": "returned",
};

export const claimNotification = internalMutation({
  args: { eventId: v.string(), runId: v.string() },
  handler: async (ctx, { eventId, runId }) => {
    const outbox: Doc<"outbox"> | null = await ctx.db
      .query("outbox")
      .withIndex("by_event", (q) => q.eq("eventId", eventId))
      .unique();
    if (!outbox) throw appError("NOT_FOUND", "Unknown eventId.");

    // A retried "loan.requested" must not reach the lender after the borrower
    // already cancelled: messages that no longer match the loan are dropped.
    const loan = await ctx.db.get(outbox.loanId);
    if (!loan || loan.status !== ANNOUNCES[outbox.type]) {
      return { claimed: false, reason: "superseded" as const };
    }
    return claim(ctx, `notify:${eventId}`, runId, { kind: "request_notification", loanId: outbox.loanId });
  },
});

export const recordNotificationResult = internalMutation({
  args: { eventId: v.string(), ...vResult },
  handler: async (ctx, { eventId, ...result }) => recordResult(ctx, `notify:${eventId}`, "request_notification", result),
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
