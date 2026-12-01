/**
 * Demo data for local development and reviewers. Internal: run it from the CLI.
 *
 *   npx convex run seed:demo
 *   npx convex run seed:demo '{"borrowerEmail":"you@example.com"}'
 *
 * With `borrowerEmail` (a user who has signed in once), that user also gets an
 * overdue loan on a lantern of their own and a pending request on a listing of
 * their own, so every view and both n8n workflows have something to show.
 *
 * Idempotent: every fixture has a stable `seedKey`, so re-running the seed (for
 * the same or another user, even after renaming a fixture) adds nothing twice
 * and never double-books a tool. Seed neighbors use fake token identifiers, so
 * nobody can sign in as them.
 */
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { toIsoDate, type Category, type Condition } from "./lib/domain";

const day = (offset: number) => toIsoDate(Date.now() + offset * 86_400_000);

const NEIGHBORS = [
  { key: "maya", name: "Maya Chen", publicName: "Maya", trustedLender: true },
  { key: "luis", name: "Luis Ortega", publicName: "Luis", trustedLender: false },
  { key: "priya", name: "Priya Nair", publicName: "Priya", trustedLender: false },
] as const;
type NeighborKey = (typeof NEIGHBORS)[number]["key"];

type Fixture = { seedKey: string; owner: Id<"users">; name: string; category: Category; condition: Condition; description: string };

const TOOLS: { owner: NeighborKey; name: string; category: Category; condition: Condition; description: string }[] = [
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
    publicName: n.publicName,
    email: `${n.key}@lendloop.example`,
    role: "user",
    trustedLender: n.trustedLender,
  });
}

/** Inserts the fixture once; returns its id and whether it was just created. */
async function ensureTool(ctx: MutationCtx, f: Fixture) {
  const existing = await ctx.db
    .query("tools")
    .withIndex("by_seed_key", (q) => q.eq("seedKey", f.seedKey))
    .unique();
  if (existing) return { toolId: existing._id, created: false };
  // A fixture from before seed keys existed: adopt it instead of duplicating it.
  const legacy = (await ctx.db.query("tools").withIndex("by_owner", (q) => q.eq("ownerId", f.owner)).collect()).find(
    (t) => t.seedKey === undefined && t.name === f.name,
  );
  if (legacy) {
    await ctx.db.patch(legacy._id, { seedKey: f.seedKey });
    return { toolId: legacy._id, created: false };
  }
  const toolId = await ctx.db.insert("tools", {
    ownerId: f.owner,
    name: f.name,
    category: f.category,
    condition: f.condition,
    description: f.description,
    seedKey: f.seedKey,
  });
  return { toolId, created: true };
}

export const demo = internalMutation({
  args: { borrowerEmail: v.optional(v.string()) },
  handler: async (ctx, { borrowerEmail }) => {
    const ids = {} as Record<NeighborKey, Id<"users">>;
    for (const n of NEIGHBORS) ids[n.key] = await upsertNeighbor(ctx, n);

    const toolIds: Record<string, Id<"tools">> = {};
    let createdTools = 0;
    for (const t of TOOLS) {
      const { toolId, created } = await ensureTool(ctx, { ...t, owner: ids[t.owner], seedKey: `demo:${t.name}` });
      toolIds[t.name] = toolId;
      if (created) createdTools++;
    }

    // Base loans only on the first run (they hang off tools created just now).
    if (createdTools === TOOLS.length) {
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

      // A dedicated lantern per user, so two users' overdue demo loans never share a tool.
      const lantern = await ensureTool(ctx, {
        seedKey: `personal:${me._id}:lantern`,
        owner: ids.maya,
        name: "Camping lantern",
        category: "camping",
        condition: "good",
        description: "Rechargeable, about 8 hours on full brightness.",
      });
      if (lantern.created) {
        await ctx.db.insert("loans", {
          toolId: lantern.toolId,
          lenderId: ids.maya,
          borrowerId: me._id,
          startDate: day(-5),
          endDate: day(-2),
          status: "approved",
          decidedAt: Date.now(),
        });
      }

      const saw = await ensureTool(ctx, {
        seedKey: `personal:${me._id}:saw`,
        owner: me._id,
        name: "Circular saw",
        category: "power_tools",
        condition: "good",
        description: "Blade guard works, safety glasses included.",
      });
      if (saw.created) {
        await ctx.db.insert("loans", {
          toolId: saw.toolId,
          lenderId: me._id,
          borrowerId: ids.luis,
          startDate: day(1),
          endDate: day(3),
          status: "pending",
        });
      }
      personal = { overdueLoanOn: "Camping lantern", pendingRequestOn: "Circular saw", created: lantern.created || saw.created };
    }

    return { neighbors: NEIGHBORS.length, createdTools, personal };
  },
});
