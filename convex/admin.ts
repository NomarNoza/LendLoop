import { v } from "convex/values";
import { daysBetween, isOverdue, serverToday } from "./lib/domain";
import { appError } from "./lib/errors";
import { adminMutation, adminQuery, getActiveTool } from "./lib/functions";
import { vLoanStatus } from "./lib/validators";
import { requeue } from "./notifications";
import { loanActivity } from "./loans";
import { removeTool as removeToolAndCancelRequests } from "./tools";

const LIMIT = 200;

export const allLoans = adminQuery({
  args: { status: v.optional(vLoanStatus), overdueOnly: v.optional(v.boolean()), today: v.optional(v.string()) },
  handler: async (ctx, { status, overdueOnly, today: clientToday }) => {
    const today = serverToday(clientToday, Date.now());
    // Filters run in the index, before the limit, so a match is never cut off by newer rows.
    const loans = overdueOnly
      ? await ctx.db
          .query("loans")
          .withIndex("by_status_end", (q) => q.eq("status", "approved").lt("endDate", today))
          .take(LIMIT)
      : status
        ? await ctx.db
            .query("loans")
            .withIndex("by_status_end", (q) => q.eq("status", status))
            .order("desc")
            .take(LIMIT)
        : await ctx.db.query("loans").order("desc").take(LIMIT);

    const rows = await Promise.all(
      loans.map(async (loan) => {
        const [tool, lender, borrower, activity] = await Promise.all([
          ctx.db.get(loan.toolId),
          ctx.db.get(loan.lenderId),
          ctx.db.get(loan.borrowerId),
          loanActivity(ctx, loan._id),
        ]);
        const overdue = isOverdue(loan, today);
        return {
          _id: loan._id,
          _creationTime: loan._creationTime,
          toolName: tool?.name ?? "Unknown tool",
          toolRemoved: tool?.removedAt !== undefined,
          lender: { name: lender?.name ?? "Unknown", trustedLender: lender?.trustedLender ?? false },
          borrower: { name: borrower?.name ?? "Unknown" },
          startDate: loan.startDate,
          endDate: loan.endDate,
          status: loan.status,
          overdue,
          daysOverdue: overdue ? daysBetween(loan.endDate, today) : 0,
          activity,
        };
      }),
    );
    return status && overdueOnly ? rows.filter((r) => r.status === status) : rows;
  },
});

export const listUsers = adminQuery({
  args: {},
  handler: async (ctx) => {
    const users = await ctx.db.query("users").order("desc").take(LIMIT);
    return Promise.all(
      users.map(async (u) => {
        const tools = await ctx.db
          .query("tools")
          .withIndex("by_owner", (q) => q.eq("ownerId", u._id))
          .collect();
        return {
          _id: u._id,
          // No email: moderating and Trusted Lender decisions don't need it.
          name: u.name,
          role: u.role,
          trustedLender: u.trustedLender,
          activeListings: tools.filter((t) => t.removedAt === undefined).length,
          isMe: u._id === ctx.viewer._id,
        };
      }),
    );
  },
});

export const setTrustedLender = adminMutation({
  args: { userId: v.id("users"), trusted: v.boolean() },
  handler: async (ctx, { userId, trusted }) => {
    const user = await ctx.db.get(userId);
    if (!user) throw appError("NOT_FOUND", "User not found.");
    await ctx.db.patch(userId, { trustedLender: trusted });
  },
});

/** Admin moderation: remove any listing, whoever owns it. */
export const removeTool = adminMutation({
  args: { toolId: v.id("tools") },
  handler: async (ctx, { toolId }) => {
    const tool = await getActiveTool(ctx, toolId);
    return removeToolAndCancelRequests(ctx, tool, ctx.viewer._id, "removed_by_admin");
  },
});

/** Everything that went wrong in the automation, so nothing fails silently. */
export const automationHealth = adminQuery({
  args: {},
  handler: async (ctx) => {
    const [failedDeliveries, pendingDeliveries, workflowErrors, failedReminders] = await Promise.all([
      ctx.db.query("outbox").withIndex("by_status", (q) => q.eq("status", "failed")).order("desc").take(50),
      ctx.db.query("outbox").withIndex("by_status", (q) => q.eq("status", "pending")).take(50),
      ctx.db
        .query("automationEvents")
        .withIndex("by_kind_status", (q) => q.eq("kind", "workflow_error").eq("status", "failed"))
        .order("desc")
        .take(50),
      ctx.db
        .query("automationEvents")
        .withIndex("by_kind_status", (q) => q.eq("kind", "overdue_reminder").eq("status", "failed"))
        .order("desc")
        .take(50),
    ]);
    return {
      failedDeliveries: failedDeliveries.map((o) => ({
        _id: o._id,
        eventId: o.eventId,
        type: o.type,
        attempts: o.attempts,
        lastError: o.lastError ?? null,
        createdAt: o._creationTime,
      })),
      // Pending deliveries that already failed once, or whose attempt is overdue
      // (e.g. the delivery action was interrupted; the sweeper cron re-queues those).
      pendingDeliveries: pendingDeliveries
        .filter((o) => o.attempts > 0 || (o.nextAttemptAt ?? 0) < Date.now() - 60_000)
        .map((o) => ({
          _id: o._id,
          type: o.type,
          attempts: o.attempts,
          lastError: o.lastError ?? null,
          nextAttemptAt: o.nextAttemptAt ?? null,
        })),
      workflowErrors: workflowErrors.map((e) => ({ _id: e._id, at: e.at, detail: e.detail ?? null })),
      failedReminders: failedReminders.map((e) => ({ _id: e._id, at: e.at, loanId: e.loanId ?? null, detail: e.detail ?? null })),
    };
  },
});

export const retryDelivery = adminMutation({
  args: { outboxId: v.id("outbox") },
  handler: async (ctx, { outboxId }) => {
    const row = await ctx.db.get(outboxId);
    if (!row) throw appError("NOT_FOUND", "Delivery not found.");
    if (row.status !== "failed") throw appError("CONFLICT", "Only failed deliveries can be retried.");
    await requeue(ctx, outboxId);
  },
});
