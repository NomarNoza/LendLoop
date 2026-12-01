/**
 * Demo data for local development and reviewers. Internal: run it from the CLI.
 *
 *   npx convex run seed:demo
 *   npx convex run seed:demo '{"borrowerEmail":"you@example.com"}'
 *
 * Safe to run more than once.
 *
 * With `borrowerEmail` (a user who has signed in once), that user also gets an
 * overdue loan and a pending request on one of their own listings, so every
 * view and both n8n workflows have something to show.
 *
 * Seed neighbors use fake token identifiers, so nobody can sign in as them.
 */
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { toIsoDate, type Category, type Condition } from "./lib/domain";

const day = (offset: number) => toIsoDate(Date.now() + offset * 86_400_000);

const NEIGHBORS = [
  { key: "maya", name: "Maya Chen", trustedLender: true },
  { key: "luis", name: "Luis Ortega", trustedLender: false },
  { key: "priya", name: "Priya Nair", trustedLender: false },
] as const;

const TOOLS: { owner: (typeof NEIGHBORS)[number]["key"]; name: string; category: Category; condition: Condition; description: string }[] = [
  { owner: "maya", name: "Cordless drill (18V)", category: "power_tools", condition: "like_new", description: "Two batteries, charger and a basic bit set." },
  { owner: "maya", name: "4-person tent", category: "camping", condition: "good", description: "Easy setup, rain fly included. Please dry before returning." },
  { owner: "maya", name: "Stand mixer", category: "kitchen", condition: "good", description: "With dough hook, whisk and paddle." },
  { owner: "luis", name: "Extension ladder (6 m)", category: "hand_tools", condition: "fair", description: "Heavy. Best picked up with a car." },
  { owner: "luis", name: "Hedge trimmer", category: "garden", condition: "good", description: "Electric, 20 m cord included." },
  { owner: "priya", name: "Pressure washer", category: "cleaning", condition: "like_new", description: "Great for patios and bikes." },
  { owner: "priya", name: "Camping stove", category: "camping", condition: "worn", description: "Works fine, bring your own gas canister." },
  { owner: "priya", name: "Badminton set", category: "sports", condition: "good", description: "Four rackets, net and shuttlecocks." },
];

async function upsertNeighbor(ctx: MutationCtx, n: (typeof NEIGHBORS)[number]) {
  const tokenIdentifier = `seed|${n.key}`;
  const existing = await ctx.db
    .query("users")
    .withIndex("by_token", (q) => q.eq("tokenIdentifier", tokenIdentifier))
    .unique();
  if (existing) return existing._id;
  return ctx.db.insert("users", {
    tokenIdentifier,
    name: n.name,
    email: `${n.key}@lendloop.example`,
    role: "user",
    trustedLender: n.trustedLender,
  });
}

export const demo = internalMutation({
  args: { borrowerEmail: v.optional(v.string()) },
  handler: async (ctx, { borrowerEmail }) => {
    const ids = {} as Record<(typeof NEIGHBORS)[number]["key"], Id<"users">>;
    for (const n of NEIGHBORS) ids[n.key] = await upsertNeighbor(ctx, n);

    const existingTools = await ctx.db.query("tools").withIndex("by_owner", (q) => q.eq("ownerId", ids.maya)).first();
    const toolIds: Record<string, Id<"tools">> = {};
    if (!existingTools) {
      for (const t of TOOLS) {
        toolIds[t.name] = await ctx.db.insert("tools", {
          ownerId: ids[t.owner],
          name: t.name,
          category: t.category,
          condition: t.condition,
          description: t.description,
        });
      }
      const loan = (tool: string, borrower: Id<"users">, lender: Id<"users">, start: number, end: number, status: "pending" | "approved" | "returned") =>
        ctx.db.insert("loans", {
          toolId: toolIds[tool],
          lenderId: lender,
          borrowerId: borrower,
          startDate: day(start),
          endDate: day(end),
          status,
          ...(status !== "pending" ? { decidedAt: Date.now() } : {}),
          ...(status === "returned" ? { returnedAt: Date.now() } : {}),
        });
      await loan("Extension ladder (6 m)", ids.priya, ids.luis, -6, -3, "approved"); // overdue
      await loan("Pressure washer", ids.maya, ids.priya, -1, 2, "approved"); // out now
      await loan("Hedge trimmer", ids.maya, ids.luis, 3, 5, "pending");
      await loan("Badminton set", ids.luis, ids.priya, -14, -10, "returned");
    }

    let personal = null;
    if (borrowerEmail) {
      const me = await ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", borrowerEmail.toLowerCase()))
        .unique();
      if (!me) throw new Error(`No user with email ${borrowerEmail}. Sign in to the app once first.`);
      // Idempotent: re-running the seed for the same user adds nothing new.
      const mayaTools = await ctx.db.query("tools").withIndex("by_owner", (q) => q.eq("ownerId", ids.maya)).collect();
      const tentId = mayaTools.find((t) => t.name === "4-person tent")?._id;
      const myLoans = await ctx.db.query("loans").withIndex("by_borrower", (q) => q.eq("borrowerId", me._id)).collect();
      if (tentId && !myLoans.some((l) => l.toolId === tentId)) {
        await ctx.db.insert("loans", {
          toolId: tentId,
          lenderId: ids.maya,
          borrowerId: me._id,
          startDate: day(-5),
          endDate: day(-2),
          status: "approved",
          decidedAt: Date.now(),
        });
      }
      const myTools = await ctx.db.query("tools").withIndex("by_owner", (q) => q.eq("ownerId", me._id)).collect();
      if (!myTools.some((t) => t.name === "Circular saw" && t.removedAt === undefined)) {
        const myToolId = await ctx.db.insert("tools", {
          ownerId: me._id,
          name: "Circular saw",
          category: "power_tools",
          condition: "good",
          description: "Blade guard works, safety glasses included.",
        });
        await ctx.db.insert("loans", {
          toolId: myToolId,
          lenderId: me._id,
          borrowerId: ids.luis,
          startDate: day(1),
          endDate: day(3),
          status: "pending",
        });
      }
      personal = { overdueLoanFor: me.name, pendingRequestOn: "Circular saw" };
    }

    return { neighbors: Object.keys(ids).length, seededTools: !existingTools, personal };
  },
});
