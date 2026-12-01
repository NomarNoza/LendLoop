/**
 * The only place in /convex allowed to import the raw `query` / `mutation`
 * builders (enforced by ESLint). Every public function picks one of these
 * wrappers, so its access level is visible in its declaration:
 *
 *   publicQuery      anyone, including signed-out visitors
 *   identityMutation signed in with Clerk, user row may not exist yet
 *   userQuery        signed-in user with a users row  -> ctx.viewer
 *   userMutation     same, for writes                 -> ctx.viewer
 *   adminQuery       viewer.role === "admin"          -> ctx.viewer
 *   adminMutation    same, for writes                 -> ctx.viewer
 *
 * Ownership checks (e.g. "only the lender can approve") live next to the
 * business logic, using the helpers at the bottom of this file.
 */
import { customCtx, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import type { UserIdentity } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import { mutation, query, type QueryCtx } from "../_generated/server";
import { appError } from "./errors";

export async function getIdentity(ctx: { auth: QueryCtx["auth"] }): Promise<UserIdentity> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw appError("UNAUTHENTICATED", "Please sign in to continue.");
  return identity;
}

export async function getViewer(ctx: QueryCtx): Promise<Doc<"users">> {
  const identity = await getIdentity(ctx);
  const viewer = await ctx.db
    .query("users")
    .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
    .unique();
  if (!viewer) throw appError("UNAUTHENTICATED", "Your account is still being set up. Try again.");
  return viewer;
}

async function getAdmin(ctx: QueryCtx): Promise<Doc<"users">> {
  const viewer = await getViewer(ctx);
  if (viewer.role !== "admin") throw appError("FORBIDDEN", "Admins only.");
  return viewer;
}

export const publicQuery = query;

export const identityMutation = customMutation(
  mutation,
  customCtx(async (ctx) => ({ identity: await getIdentity(ctx) })),
);

export const userQuery = customQuery(
  query,
  customCtx(async (ctx) => ({ viewer: await getViewer(ctx) })),
);

export const userMutation = customMutation(
  mutation,
  customCtx(async (ctx) => ({ viewer: await getViewer(ctx) })),
);

export const adminQuery = customQuery(
  query,
  customCtx(async (ctx) => ({ viewer: await getAdmin(ctx) })),
);

export const adminMutation = customMutation(
  mutation,
  customCtx(async (ctx) => ({ viewer: await getAdmin(ctx) })),
);

// ---------------------------------------------------------------------------
// Ownership helpers
// ---------------------------------------------------------------------------

export async function getActiveTool(ctx: QueryCtx, toolId: Id<"tools">) {
  const tool = await ctx.db.get(toolId);
  if (!tool || tool.removedAt !== undefined) throw appError("NOT_FOUND", "That tool is no longer listed.");
  return tool;
}

export function assertOwner(viewer: Doc<"users">, ownerId: Id<"users">, action: string) {
  if (viewer._id !== ownerId) throw appError("FORBIDDEN", `Only the owner can ${action}.`);
}

/** Lender, borrower, or an admin. */
export function assertLoanParticipantOrAdmin(viewer: Doc<"users">, loan: Doc<"loans">) {
  const allowed =
    viewer.role === "admin" || viewer._id === loan.lenderId || viewer._id === loan.borrowerId;
  if (!allowed) throw appError("FORBIDDEN", "You are not part of this loan.");
}
