/**
 * Write-backs from n8n. Internal only: reachable exclusively through the
 * signed HTTP routes in http.ts.
 *
 * Both workflows use the same protocol per message (a reminder, or a loan
 * notification):
 *
 *   claim(key, runId)                 -> { claimed, claimToken } | { claimed: false, reason }
 *   deliverMock(key, claimToken, msg) -> the mock channel: deliver + record in ONE transaction
 *   result(key, claimToken, failed)   -> when delivery could not happen
 *
 * - `key` is unique per message (`reminder:<loanId>:<day>`, `notify:<eventId>`),
 *   so retries and re-runs never create a second record.
 * - A claim is a 15-minute lease. A repeated claim from the same `runId`
 *   (an n8n HTTP retry after a lost response) gets the same live lease back;
 *   once a lease has expired, anyone (including that run) gets a fresh one.
 * - The mock channel is exactly-once: `deliverMock` writes the message to the
 *   `messages` mailbox and marks the key sent atomically, and only while the
 *   caller holds the live lease. It re-checks, at that moment, that the
 *   message still applies (today's reminder, a loan still in the announced
 *   status). A real channel replaces it with a provider call that honors the
 *   same key, then reports through `result`.
 * - Results must carry a token issued for that key. A "failed" only counts
 *   from the current lease; a "sent" from any issued token wins.
 */
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import {
  daysBetween,
  isOverdue,
  publicNameOf,
  toIsoDate,
  type AutomationKind,
  type LoanEventType,
  type LoanStatus,
} from "./lib/domain";
import { appError } from "./lib/errors";

export const LEASE_MS = 15 * 60_000;
const DETAIL_MAX = 500;
const OVERDUE_PAGE = 100;
const MAX_TOKENS_KEPT = 10;

export function reminderKey(loanId: Id<"loans">, asOf: string) {
  return `reminder:${loanId}:${asOf}`;
}

async function findByKey(ctx: MutationCtx, idempotencyKey: string) {
  return ctx.db
    .query("automationEvents")
    .withIndex("by_key", (q) => q.eq("idempotencyKey", idempotencyKey))
    .unique();
}

const leaseIsLive = (e: Doc<"automationEvents">, now: number) => e.status === "claimed" && now - e.at < LEASE_MS;

type Skip = "already_sent" | "in_progress" | "not_overdue" | "stale_date" | "superseded";
type ClaimResult = { claimed: true; claimToken: string; reason: null } | { claimed: false; reason: Skip };

async function claim(
  ctx: MutationCtx,
  key: string,
  runId: string,
  fresh: { kind: AutomationKind; loanId: Id<"loans"> },
): Promise<ClaimResult> {
  const now = Date.now();
  const existing = await findByKey(ctx, key);
  if (existing?.status === "sent") return { claimed: false, reason: "already_sent" };
  if (existing && leaseIsLive(existing, now)) {
    // Same run retrying its own claim: hand back its live lease.
    if (existing.claimedBy === runId && existing.claimToken) return { claimed: true, claimToken: existing.claimToken, reason: null };
    return { claimed: false, reason: "in_progress" };
  }

  // No live lease (new, failed, or expired, even if it was this run's): take a fresh one.
  const attempts = (existing?.attempts ?? 0) + 1;
  const claimToken = `${runId}#${attempts}`;
  const previous = existing?.issuedTokens ?? (existing?.claimToken ? [existing.claimToken] : []);
  const issuedTokens = [...previous, claimToken].slice(-MAX_TOKENS_KEPT);
  const lease = { status: "claimed" as const, at: now, attempts, claimedBy: runId, claimToken, issuedTokens };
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
  // Rows claimed before `issuedTokens` existed only carry their current token.
  const issued = existing.issuedTokens ?? (existing.claimToken ? [existing.claimToken] : []);
  if (!issued.includes(r.claimToken)) throw appError("INVALID_INPUT", "That claimToken was never issued for this key.");
  if (existing.status === "sent") return { duplicate: true, ignored: null };
  if (r.status === "failed") {
    if (existing.claimToken !== r.claimToken) return { duplicate: false, ignored: "stale_claim" as const };
    if (existing.status === "failed") return { duplicate: true, ignored: null };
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
// Which message a key refers to, and whether it still applies right now
// ---------------------------------------------------------------------------

/** The loan status each event announces. If the loan moved on, the message is obsolete. */
const ANNOUNCES: Record<LoanEventType, LoanStatus> = {
  "loan.requested": "pending",
  "loan.approved": "approved",
  "loan.declined": "declined",
  "loan.cancelled": "cancelled",
  "loan.returned": "returned",
};

/** Which message a key refers to, whether it still applies, and who receives it (resolved now). */
type Target = { kind: AutomationKind; loanId: Id<"loans">; stillApplies: Skip | null; recipientId: Id<"users"> | null };

async function resolveKey(ctx: MutationCtx, key: string): Promise<Target> {
  const reminder = /^reminder:([^:]+):(\d{4}-\d{2}-\d{2})$/.exec(key);
  if (reminder) {
    const loanId = ctx.db.normalizeId("loans", reminder[1]);
    if (!loanId) throw appError("INVALID_INPUT", "Malformed reminder key.");
    const loan = await ctx.db.get(loanId);
    if (!loan) throw appError("NOT_FOUND", "Loan not found.");
    // The day comes from the server, never from the key: a run that crosses
    // midnight (or a forged future key) can't send a reminder for another day.
    const stillApplies =
      reminder[2] !== toIsoDate(Date.now()) ? "stale_date" : !isOverdue(loan, reminder[2]) ? "not_overdue" : null;
    return { kind: "overdue_reminder", loanId, stillApplies, recipientId: loan.borrowerId };
  }
  const notify = /^notify:([0-9a-f-]{36})$/.exec(key);
  if (notify) {
    const outbox = await ctx.db
      .query("outbox")
      .withIndex("by_event", (q) => q.eq("eventId", notify[1]))
      .unique();
    if (!outbox) throw appError("NOT_FOUND", "Unknown eventId.");
    // A retried "loan.requested" must not reach the lender after the borrower cancelled.
    const loan = await ctx.db.get(outbox.loanId);
    const stillApplies = !loan || loan.status !== ANNOUNCES[outbox.type] ? "superseded" : null;
    const recipientId = loan ? (outbox.recipientRole === "lender" ? loan.lenderId : loan.borrowerId) : null;
    return { kind: "request_notification", loanId: outbox.loanId, stillApplies, recipientId };
  }
  throw appError("INVALID_INPUT", "Malformed key.");
}

// ---------------------------------------------------------------------------
// Workflow 2: overdue reminders
// ---------------------------------------------------------------------------

/**
 * One page of overdue loans as of `asOf`, minus the ones already reminded that
 * day. Paginated by cursor over the index, so a page that is entirely
 * "already reminded" still advances, and no loan can be starved by the others.
 * Only what a reminder needs: the key, borrower first name and email, tool
 * name, due date. No lender data, no separate loan id (it's in the key).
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
      if (existing?.status === "sent" || existing?.status === "skipped") continue;

      const [tool, borrower] = await Promise.all([ctx.db.get(loan.toolId), ctx.db.get(loan.borrowerId)]);
      loans.push({
        reminderKey: key,
        toolName: tool?.name ?? "the tool",
        dueDate: loan.endDate,
        daysOverdue: daysBetween(loan.endDate, asOf),
        borrower: { firstName: publicNameOf(borrower), email: borrower?.email ?? null },
      });
    }
    return { loans, cursor: page.continueCursor, isDone: page.isDone };
  },
});

export const claimReminder = internalMutation({
  args: { reminderKey: v.string(), runId: v.string() },
  handler: async (ctx, { reminderKey: key, runId }) => {
    const target = await resolveKey(ctx, key);
    if (target.kind !== "overdue_reminder") throw appError("INVALID_INPUT", "Malformed reminderKey.");
    if (target.stillApplies) return { claimed: false, reason: target.stillApplies };
    return claim(ctx, key, runId, { kind: target.kind, loanId: target.loanId });
  },
});

export const recordReminderResult = internalMutation({
  args: { reminderKey: v.string(), ...vResult },
  handler: async (ctx, { reminderKey: key, ...result }) => recordResult(ctx, key, "overdue_reminder", result),
});

// ---------------------------------------------------------------------------
// Workflow 1: request notifications
// ---------------------------------------------------------------------------

export const claimNotification = internalMutation({
  args: { eventId: v.string(), runId: v.string() },
  handler: async (ctx, { eventId, runId }) => {
    const target = await resolveKey(ctx, `notify:${eventId}`);
    if (target.stillApplies) return { claimed: false, reason: target.stillApplies };
    return claim(ctx, `notify:${eventId}`, runId, { kind: target.kind, loanId: target.loanId });
  },
});

export const recordNotificationResult = internalMutation({
  args: { eventId: v.string(), ...vResult },
  handler: async (ctx, { eventId, ...result }) => recordResult(ctx, `notify:${eventId}`, "request_notification", result),
});

// ---------------------------------------------------------------------------
// The mock channel (both workflows)
// ---------------------------------------------------------------------------

/**
 * Delivers a message through the mock channel and records it as sent, in one
 * transaction. Exactly-once: a duplicate call is acknowledged without a second
 * message, a caller without the live lease delivers nothing, and a message
 * that stopped applying (day over, loan returned or moved on) is recorded as
 * `skipped`, not delivered. The recipient's address is resolved here, from
 * current data: whatever address n8n had in hand is not trusted.
 */
export const deliverMock = internalMutation({
  args: {
    key: v.string(),
    claimToken: v.string(),
    subject: v.string(),
    text: v.string(),
  },
  handler: async (ctx, { key, claimToken, subject, text }) => {
    const existing = await findByKey(ctx, key);
    if (!existing) throw appError("NOT_FOUND", "Unknown key. Claim it first.");
    if (existing.status === "sent") return { delivered: false, reason: "already_sent" as const };
    if (existing.claimToken !== claimToken || !leaseIsLive(existing, Date.now())) {
      return { delivered: false, reason: "lease_lost" as const };
    }
    const target = await resolveKey(ctx, key);
    if (target.stillApplies) {
      await ctx.db.patch(existing._id, { status: "skipped", at: Date.now(), detail: `not delivered: ${target.stillApplies}` });
      return { delivered: false, reason: target.stillApplies };
    }
    const recipient = target.recipientId ? await ctx.db.get(target.recipientId) : null;
    if (!recipient?.email) {
      await ctx.db.patch(existing._id, { status: "failed", at: Date.now(), channel: "mock", detail: "recipient has no email address" });
      return { delivered: false, reason: "no_email" as const };
    }

    const at = Date.now();
    await ctx.db.insert("messages", {
      key,
      kind: target.kind,
      loanId: target.loanId,
      to: recipient.email,
      subject: subject.slice(0, 200),
      text: text.slice(0, 2000),
      at,
    });
    await ctx.db.patch(existing._id, { status: "sent", at, channel: "mock", detail: undefined });
    return { delivered: true, reason: null };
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
