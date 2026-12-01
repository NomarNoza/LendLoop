import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { LIMITS, occupiedRange, publicNameOf, serverToday, toIsoDate } from "./lib/domain";
import { appError } from "./lib/errors";
import { assertOwner, getActiveTool, publicQuery, userMutation, userQuery } from "./lib/functions";
import { vCategory, vCondition } from "./lib/validators";
import { enqueueLoanEvent } from "./notifications";

const CATALOG_LIMIT = 200;

/** Client refresh signal (changes every few minutes); its value is ignored. See serverToday. */
const vRefresh = v.optional(v.string());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cleanToolInput(input: { name: string; description: string }) {
  const name = input.name.trim().replace(/\s+/g, " ");
  const description = input.description.trim();
  if (name.length < LIMITS.toolNameMin || name.length > LIMITS.toolNameMax) {
    throw appError("INVALID_INPUT", `Name must be ${LIMITS.toolNameMin}-${LIMITS.toolNameMax} characters.`);
  }
  if (description.length === 0) {
    throw appError("INVALID_INPUT", "Add a short description so neighbors know what they're borrowing.");
  }
  if (description.length > LIMITS.descriptionMax) {
    throw appError("INVALID_INPUT", `Description must be at most ${LIMITS.descriptionMax} characters.`);
  }
  return { name, description };
}

/** Active listings, newest first. The category filter runs in the index, before the limit. */
async function activeTools(ctx: QueryCtx, category?: Doc<"tools">["category"]) {
  const q = category
    ? ctx.db.query("tools").withIndex("by_removed_category", (i) => i.eq("removedAt", undefined).eq("category", category))
    : ctx.db.query("tools").withIndex("by_removed", (i) => i.eq("removedAt", undefined));
  return q.order("desc").take(CATALOG_LIMIT);
}

export async function approvedLoansFor(ctx: QueryCtx, toolId: Id<"tools">) {
  return ctx.db
    .query("loans")
    .withIndex("by_tool_status", (q) => q.eq("toolId", toolId).eq("status", "approved"))
    .collect();
}

/**
 * A tool is "on loan" once an approved loan has started and until it is
 * marked returned (an overdue loan keeps it out). `booked` lists every range
 * the tool is blocked for, from today on, with overdue loans extended to today.
 */
export async function toolAvailability(ctx: QueryCtx, toolId: Id<"tools">, today: string) {
  const approved = await approvedLoansFor(ctx, toolId);
  const current = approved.find((l) => l.startDate <= today);
  const seen = new Set<string>();
  const booked = approved
    .map((l) => occupiedRange(l, today))
    .filter((r) => r.endDate >= today)
    .filter((r) => !seen.has(`${r.startDate}|${r.endDate}`) && Boolean(seen.add(`${r.startDate}|${r.endDate}`)))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  return {
    status: current ? ("on_loan" as const) : ("available" as const),
    dueBack: current?.endDate ?? null,
    overdue: current !== undefined && current.endDate < today,
    booked,
    upcoming: booked.filter((r) => r.startDate > today),
  };
}

/**
 * Soft-deletes a tool and cancels its pending requests (each borrower is
 * notified). Bounded by LIMITS.maxPendingPerTool. Approved loans are left
 * alone: the tool still has to come back.
 */
export async function removeTool(
  ctx: MutationCtx,
  tool: Doc<"tools">,
  removedBy: Id<"users">,
  reason: "removed_by_owner" | "removed_by_admin",
) {
  await ctx.db.patch(tool._id, { removedAt: Date.now(), removedBy });
  const pending = await ctx.db
    .query("loans")
    .withIndex("by_tool_status", (q) => q.eq("toolId", tool._id).eq("status", "pending"))
    .collect();
  for (const loan of pending) {
    const patch = { status: "cancelled" as const, cancelledAt: Date.now(), systemReason: reason };
    await ctx.db.patch(loan._id, patch);
    await enqueueLoanEvent(ctx, { ...loan, ...patch }, "loan.cancelled", "borrower", reason);
  }
  return { cancelledRequests: pending.length };
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

/**
 * Landing-page catalog for signed-out visitors: tools available today, name
 * and category only. No ids, owners, descriptions or dates leave the server.
 */
export const publicCatalog = publicQuery({
  args: { refresh: vRefresh },
  handler: async (ctx, args) => {
    const today = serverToday(args.refresh, Date.now());
    const tools = await activeTools(ctx);
    const result: { name: string; category: Doc<"tools">["category"] }[] = [];
    for (const tool of tools) {
      const { status } = await toolAvailability(ctx, tool._id, today);
      if (status === "available") result.push({ name: tool.name, category: tool.category });
    }
    return result;
  },
});

// ---------------------------------------------------------------------------
// Signed-in users
// ---------------------------------------------------------------------------

export const list = userQuery({
  args: { category: v.optional(vCategory), refresh: vRefresh },
  handler: async (ctx, args) => {
    const today = serverToday(args.refresh, Date.now());
    const tools = await activeTools(ctx, args.category);

    return Promise.all(
      tools.map(async (tool) => {
        const [owner, availability, myPending] = await Promise.all([
          ctx.db.get(tool.ownerId),
          toolAvailability(ctx, tool._id, today),
          ctx.db
            .query("loans")
            .withIndex("by_tool_status", (q) => q.eq("toolId", tool._id).eq("status", "pending"))
            .filter((q) => q.eq(q.field("borrowerId"), ctx.viewer._id))
            .first(),
        ]);
        return {
          _id: tool._id,
          name: tool.name,
          category: tool.category,
          condition: tool.condition,
          description: tool.description,
          // Other neighbors see a first name and the trust badge, never an email.
          owner: { firstName: publicNameOf(owner), trustedLender: owner?.trustedLender ?? false },
          isMine: tool.ownerId === ctx.viewer._id,
          availability,
          hasPendingRequest: myPending !== null,
        };
      }),
    );
  },
});

export const myListings = userQuery({
  args: { refresh: vRefresh },
  handler: async (ctx, args) => {
    const today = serverToday(args.refresh, Date.now());
    const tools = await ctx.db
      .query("tools")
      .withIndex("by_owner", (q) => q.eq("ownerId", ctx.viewer._id))
      .order("desc")
      .collect();
    return Promise.all(
      tools
        .filter((t) => t.removedAt === undefined)
        .map(async (tool) => {
          const [availability, pending] = await Promise.all([
            toolAvailability(ctx, tool._id, today),
            ctx.db
              .query("loans")
              .withIndex("by_tool_status", (q) => q.eq("toolId", tool._id).eq("status", "pending"))
              .collect(),
          ]);
          return {
            _id: tool._id,
            name: tool.name,
            category: tool.category,
            condition: tool.condition,
            description: tool.description,
            availability,
            pendingRequests: pending.length,
          };
        }),
    );
  },
});

const toolFields = {
  name: v.string(),
  category: vCategory,
  condition: vCondition,
  description: v.string(),
};

export const create = userMutation({
  args: toolFields,
  handler: async (ctx, args) => {
    const { name, description } = cleanToolInput(args);
    return ctx.db.insert("tools", {
      ownerId: ctx.viewer._id,
      name,
      description,
      category: args.category,
      condition: args.condition,
    });
  },
});

export const update = userMutation({
  args: { toolId: v.id("tools"), ...toolFields },
  handler: async (ctx, { toolId, ...args }) => {
    const tool = await getActiveTool(ctx, toolId);
    assertOwner(ctx.viewer, tool.ownerId, "edit this tool");
    const { name, description } = cleanToolInput(args);
    await ctx.db.patch(toolId, { name, description, category: args.category, condition: args.condition });
  },
});

export const remove = userMutation({
  args: { toolId: v.id("tools") },
  handler: async (ctx, { toolId }) => {
    const tool = await getActiveTool(ctx, toolId);
    assertOwner(ctx.viewer, tool.ownerId, "delete this tool");
    const { status, upcoming } = await toolAvailability(ctx, toolId, toIsoDate(Date.now()));
    if (status === "on_loan") {
      throw appError("CONFLICT", "This tool is out on loan. Mark it returned before deleting it.");
    }
    if (upcoming.length > 0) {
      throw appError("CONFLICT", "This tool has an approved booking coming up, so it can't be deleted yet.");
    }
    return removeTool(ctx, tool, ctx.viewer._id, "removed_by_owner");
  },
});
