import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import {
  LIMITS,
  daysBetween,
  isIsoDate,
  isOverdue,
  occupiedRange,
  publicNameOf,
  rangesOverlap,
  serverToday,
  toIsoDate,
  type LoanStatus,
} from "./lib/domain";
import { appError } from "./lib/errors";
import { assertLoanParticipantOrAdmin, getActiveTool, userMutation, userQuery } from "./lib/functions";
import { enqueueLoanEvent } from "./notifications";
import { approvedLoansFor } from "./tools";

/** Closed loans shown as history. Open ones (pending/approved) are always listed in full. */
const HISTORY_LIMIT = 50;
const OPEN: LoanStatus[] = ["pending", "approved"];
const ACTIVITY_LIMIT = 10;
/** Client refresh signal (changes every few minutes); its value is ignored. See serverToday. */
const vRefresh = v.optional(v.string());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function validateRange(startDate: string, endDate: string, today: string) {
  if (!isIsoDate(startDate) || !isIsoDate(endDate)) {
    throw appError("INVALID_INPUT", "Dates must be valid calendar dates (YYYY-MM-DD).");
  }
  if (startDate < today) throw appError("INVALID_INPUT", "The loan can't start in the past.");
  if (endDate < startDate) throw appError("INVALID_INPUT", "The end date must be on or after the start date.");
  if (daysBetween(startDate, endDate) + 1 > LIMITS.maxLoanDays) {
    throw appError("INVALID_INPUT", `Loans can last at most ${LIMITS.maxLoanDays} days.`);
  }
  if (daysBetween(today, startDate) > LIMITS.maxLeadDays) {
    throw appError("INVALID_INPUT", `Loans can start at most ${LIMITS.maxLeadDays} days from today.`);
  }
}

/** True if `range` collides with any approved loan, counting unreturned overdue loans as still out. */
async function collidesWithApproved(
  ctx: QueryCtx,
  toolId: Id<"tools">,
  range: { startDate: string; endDate: string },
  today: string,
  ignore?: Id<"loans">,
) {
  const approved = await approvedLoansFor(ctx, toolId);
  return approved.some((l) => l._id !== ignore && rangesOverlap(occupiedRange(l, today), range));
}

async function getLoan(ctx: QueryCtx, loanId: Id<"loans">) {
  const loan = await ctx.db.get(loanId);
  if (!loan) throw appError("NOT_FOUND", "That request no longer exists.");
  return loan;
}

function assertStatus(loan: Doc<"loans">, expected: LoanStatus, action: string) {
  if (loan.status !== expected) {
    throw appError("CONFLICT", `Can't ${action}: this request is already ${loan.status}.`);
  }
}

async function setStatus(
  ctx: MutationCtx,
  loan: Doc<"loans">,
  patch: Partial<Pick<Doc<"loans">, "status" | "decidedAt" | "returnedAt" | "cancelledAt" | "systemReason">>,
) {
  await ctx.db.patch(loan._id, patch);
  return { ...loan, ...patch } as Doc<"loans">;
}

/** Recent automation activity for a loan, newest first (bonus feature). */
export async function loanActivity(ctx: QueryCtx, loanId: Id<"loans">) {
  const events = await ctx.db
    .query("automationEvents")
    .withIndex("by_loan", (q) => q.eq("loanId", loanId))
    .order("desc")
    .take(ACTIVITY_LIMIT);
  return events
    .filter((e) => e.status === "sent" || e.status === "failed")
    .map((e) => ({ kind: e.kind, status: e.status, at: e.at, channel: e.channel ?? null }));
}

/** The view of a loan a participant gets: the counterpart's first name only. */
async function toLoanView(ctx: QueryCtx, loan: Doc<"loans">, perspective: "borrower" | "lender", today: string) {
  const [tool, counterpart, activity] = await Promise.all([
    ctx.db.get(loan.toolId),
    ctx.db.get(perspective === "borrower" ? loan.lenderId : loan.borrowerId),
    loanActivity(ctx, loan._id),
  ]);
  const overdue = isOverdue(loan, today);
  return {
    _id: loan._id,
    _creationTime: loan._creationTime,
    tool: { name: tool?.name ?? "Removed tool", category: tool?.category ?? "other", removed: tool?.removedAt !== undefined },
    counterpart: {
      firstName: publicNameOf(counterpart),
      trustedLender: perspective === "borrower" ? (counterpart?.trustedLender ?? false) : false,
    },
    startDate: loan.startDate,
    endDate: loan.endDate,
    status: loan.status,
    started: loan.startDate <= today,
    overdue,
    daysOverdue: overdue ? daysBetween(loan.endDate, today) : 0,
    systemReason: loan.systemReason ?? null,
    activity,
  };
}

// ---------------------------------------------------------------------------
// Borrower actions
// ---------------------------------------------------------------------------

export const request = userMutation({
  args: { toolId: v.id("tools"), startDate: v.string(), endDate: v.string() },
  handler: async (ctx, { toolId, startDate, endDate }) => {
    const today = toIsoDate(Date.now());
    validateRange(startDate, endDate, today);

    const tool = await getActiveTool(ctx, toolId);
    if (tool.ownerId === ctx.viewer._id) throw appError("FORBIDDEN", "You can't borrow your own tool.");

    const pending = await ctx.db
      .query("loans")
      .withIndex("by_tool_status", (q) => q.eq("toolId", toolId).eq("status", "pending"))
      .collect();
    if (pending.some((l) => l.borrowerId === ctx.viewer._id)) {
      throw appError("CONFLICT", "You already have a pending request for this tool.");
    }
    if (pending.length >= LIMITS.maxPendingPerTool) {
      throw appError("CONFLICT", "This tool has too many open requests right now. Try again later.");
    }
    if (await collidesWithApproved(ctx, toolId, { startDate, endDate }, today)) {
      throw appError("CONFLICT", "The tool is already booked or still out for some of those dates.");
    }

    const loanId = await ctx.db.insert("loans", {
      toolId,
      lenderId: tool.ownerId,
      borrowerId: ctx.viewer._id,
      startDate,
      endDate,
      status: "pending",
    });
    await enqueueLoanEvent(ctx, (await ctx.db.get(loanId))!, "loan.requested", "lender");
    return loanId;
  },
});

/** Borrower withdraws: a pending request, or an approved loan that hasn't started yet. */
export const cancel = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await getLoan(ctx, loanId);
    if (loan.borrowerId !== ctx.viewer._id) throw appError("FORBIDDEN", "Only the borrower can cancel this request.");
    const today = toIsoDate(Date.now());
    const cancellable = loan.status === "pending" || (loan.status === "approved" && loan.startDate > today);
    if (!cancellable) {
      throw appError(
        "CONFLICT",
        loan.status === "approved"
          ? "This loan has already started. The owner marks it returned when you bring it back."
          : `Can't cancel: this request is already ${loan.status}.`,
      );
    }
    const updated = await setStatus(ctx, loan, { status: "cancelled", cancelledAt: Date.now() });
    await enqueueLoanEvent(ctx, updated, "loan.cancelled", "lender");
  },
});

// ---------------------------------------------------------------------------
// Lender actions
// ---------------------------------------------------------------------------

function assertLender(viewer: Doc<"users">, loan: Doc<"loans">, action: string) {
  if (loan.lenderId !== viewer._id) throw appError("FORBIDDEN", `Only the tool's owner can ${action}.`);
}

export const approve = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await getLoan(ctx, loanId);
    assertLender(ctx.viewer, loan, "approve this request");
    assertStatus(loan, "pending", "approve");
    await getActiveTool(ctx, loan.toolId);

    const today = toIsoDate(Date.now());
    if (loan.endDate < today) throw appError("CONFLICT", "These dates have already passed. Decline the request instead.");
    if (await collidesWithApproved(ctx, loan.toolId, loan, today, loan._id)) {
      throw appError("CONFLICT", "Those dates overlap another approved loan, or the tool isn't back yet.");
    }

    const updated = await setStatus(ctx, loan, { status: "approved", decidedAt: Date.now() });
    await enqueueLoanEvent(ctx, updated, "loan.approved", "borrower");

    // Other pending requests for the same dates can no longer be granted.
    // Bounded by LIMITS.maxPendingPerTool, enforced when requests are made.
    const competing = await ctx.db
      .query("loans")
      .withIndex("by_tool_status", (q) => q.eq("toolId", loan.toolId).eq("status", "pending"))
      .collect();
    for (const other of competing) {
      if (other._id === loan._id || !rangesOverlap(other, loan)) continue;
      const declined = await setStatus(ctx, other, { status: "declined", decidedAt: Date.now(), systemReason: "dates_taken" });
      await enqueueLoanEvent(ctx, declined, "loan.declined", "borrower", "dates_taken");
    }
  },
});

export const decline = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await getLoan(ctx, loanId);
    assertLender(ctx.viewer, loan, "decline this request");
    assertStatus(loan, "pending", "decline");
    const updated = await setStatus(ctx, loan, { status: "declined", decidedAt: Date.now() });
    await enqueueLoanEvent(ctx, updated, "loan.declined", "borrower");
  },
});

/** Only once the loan has started: a future booking can't be "returned" (and so freed) early. */
export const markReturned = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await getLoan(ctx, loanId);
    assertLender(ctx.viewer, loan, "mark this loan as returned");
    assertStatus(loan, "approved", "mark as returned");
    if (loan.startDate > toIsoDate(Date.now())) {
      throw appError("CONFLICT", "This loan hasn't started yet, so there's nothing to return.");
    }
    const updated = await setStatus(ctx, loan, { status: "returned", returnedAt: Date.now() });
    await enqueueLoanEvent(ctx, updated, "loan.returned", "borrower");
  },
});

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/**
 * A participant's loans: every open one (pending or approved, via the
 * `*_status` index, never cut off by newer history) plus recent closed ones.
 */
async function loansFor(ctx: QueryCtx, side: "borrower" | "lender", userId: Id<"users">) {
  const open = (
    await Promise.all(
      OPEN.map((status) =>
        side === "borrower"
          ? ctx.db.query("loans").withIndex("by_borrower_status", (q) => q.eq("borrowerId", userId).eq("status", status)).collect()
          : ctx.db.query("loans").withIndex("by_lender_status", (q) => q.eq("lenderId", userId).eq("status", status)).collect(),
      ),
    )
  ).flat();
  const recent =
    side === "borrower"
      ? await ctx.db.query("loans").withIndex("by_borrower", (q) => q.eq("borrowerId", userId)).order("desc").take(HISTORY_LIMIT + open.length)
      : await ctx.db.query("loans").withIndex("by_lender", (q) => q.eq("lenderId", userId)).order("desc").take(HISTORY_LIMIT + open.length);
  const history = recent.filter((l) => !OPEN.includes(l.status)).slice(0, HISTORY_LIMIT);
  return [...open, ...history].sort((a, b) => b._creationTime - a._creationTime);
}

export const myRequests = userQuery({
  args: { refresh: vRefresh },
  handler: async (ctx, args) => {
    const today = serverToday(args.refresh, Date.now());
    const loans = await loansFor(ctx, "borrower", ctx.viewer._id);
    return Promise.all(loans.map((l) => toLoanView(ctx, l, "borrower", today)));
  },
});

export const incoming = userQuery({
  args: { refresh: vRefresh },
  handler: async (ctx, args) => {
    const today = serverToday(args.refresh, Date.now());
    const loans = await loansFor(ctx, "lender", ctx.viewer._id);
    return Promise.all(loans.map((l) => toLoanView(ctx, l, "lender", today)));
  },
});

/** Badge count for the "Incoming" nav item: every pending request, from the index. */
export const incomingPendingCount = userQuery({
  args: {},
  handler: async (ctx) => {
    const pending = await ctx.db
      .query("loans")
      .withIndex("by_lender_status", (q) => q.eq("lenderId", ctx.viewer._id).eq("status", "pending"))
      .collect();
    return pending.length;
  },
});

export const activity = userQuery({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await getLoan(ctx, loanId);
    assertLoanParticipantOrAdmin(ctx.viewer, loan);
    return loanActivity(ctx, loanId);
  },
});
