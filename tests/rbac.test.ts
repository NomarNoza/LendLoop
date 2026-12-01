/**
 * RBAC is enforced in Convex functions, not in the UI. Each test calls the
 * backend directly as a different identity and checks it is refused.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { day, drill, expectCode, pinClock, setup, signIn } from "./setup";

vi.stubEnv("N8N_LOAN_EVENTS_URL", "");
// Loan changes schedule outbox deliveries; keep them from running on real timers.
beforeEach(() => {
  pinClock();
});

async function world() {
  const t = setup();
  const ana = await signIn(t, "Ana Lender");
  const bo = await signIn(t, "Bo Borrower");
  const cy = await signIn(t, "Cy Stranger");
  const admin = await signIn(t, "Ada Admin", "admin");
  const toolId = await ana.as.mutation(api.tools.create, drill);
  return { t, ana, bo, cy, admin, toolId };
}

describe("signed-out visitors", () => {
  test("see only name and category in the public catalog", async () => {
    const { t } = await world();
    const catalog = await t.query(api.tools.publicCatalog, {});
    expect(catalog).toEqual([{ name: "Cordless drill", category: "power_tools" }]);
  });

  test("cannot read the full list or write anything", async () => {
    const { t, toolId } = await world();
    await expectCode(t.query(api.tools.list, {}), "UNAUTHENTICATED");
    await expectCode(t.mutation(api.tools.create, drill), "UNAUTHENTICATED");
    await expectCode(
      t.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) }),
      "UNAUTHENTICATED",
    );
    await expectCode(t.query(api.admin.allLoans, {}), "UNAUTHENTICATED");
  });
});

describe("listings", () => {
  test("only the owner can edit or delete a listing", async () => {
    const { ana, cy, toolId } = await world();
    await expectCode(cy.as.mutation(api.tools.update, { toolId, ...drill, name: "Mine now" }), "FORBIDDEN");
    await expectCode(cy.as.mutation(api.tools.remove, { toolId }), "FORBIDDEN");
    await ana.as.mutation(api.tools.update, { toolId, ...drill, name: "Drill (blue)" });
    await ana.as.mutation(api.tools.remove, { toolId });
  });

  test("other users see the owner's first name, never their email", async () => {
    const { bo } = await world();
    const [tool] = await bo.as.query(api.tools.list, {});
    expect(tool.owner).toEqual({ firstName: "Ana", trustedLender: false });
    expect(JSON.stringify(tool)).not.toContain("@example.com");
  });
});

describe("loan requests", () => {
  test("nobody can borrow their own tool", async () => {
    const { ana, toolId } = await world();
    await expectCode(ana.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) }), "FORBIDDEN");
  });

  test("only the lender can approve, decline or mark returned", async () => {
    const { ana, bo, cy, admin, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(0), endDate: day(2) });

    for (const who of [bo, cy, admin]) {
      await expectCode(who.as.mutation(api.loans.approve, { loanId }), "FORBIDDEN");
      await expectCode(who.as.mutation(api.loans.decline, { loanId }), "FORBIDDEN");
    }
    await ana.as.mutation(api.loans.approve, { loanId });
    for (const who of [bo, cy, admin]) {
      await expectCode(who.as.mutation(api.loans.markReturned, { loanId }), "FORBIDDEN");
    }
    await ana.as.mutation(api.loans.markReturned, { loanId });
  });

  test("only the borrower can cancel their request", async () => {
    const { ana, bo, cy, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await expectCode(ana.as.mutation(api.loans.cancel, { loanId }), "FORBIDDEN");
    await expectCode(cy.as.mutation(api.loans.cancel, { loanId }), "FORBIDDEN");
    await bo.as.mutation(api.loans.cancel, { loanId });
  });

  test("users only see loans they are part of", async () => {
    const { ana, bo, cy, admin, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    expect(await cy.as.query(api.loans.myRequests, {})).toHaveLength(0);
    expect(await cy.as.query(api.loans.incoming, {})).toHaveLength(0);
    expect(await ana.as.query(api.loans.incoming, {})).toHaveLength(1);
    await expectCode(cy.as.query(api.loans.activity, { loanId }), "FORBIDDEN");
    await admin.as.query(api.loans.activity, { loanId });
  });
});

describe("admin", () => {
  test("regular users cannot call any admin function", async () => {
    const { ana, bo, toolId } = await world();
    await expectCode(bo.as.query(api.admin.allLoans, {}), "FORBIDDEN");
    await expectCode(bo.as.query(api.admin.listUsers, {}), "FORBIDDEN");
    await expectCode(bo.as.query(api.admin.automationHealth, {}), "FORBIDDEN");
    await expectCode(bo.as.mutation(api.admin.setTrustedLender, { userId: bo.userId, trusted: true }), "FORBIDDEN");
    await expectCode(ana.as.mutation(api.admin.removeTool, { toolId }), "FORBIDDEN");
  });

  test("can remove any listing, which cancels its pending requests", async () => {
    const { bo, admin, toolId, t } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    expect(await admin.as.mutation(api.admin.removeTool, { toolId })).toEqual({ cancelledRequests: 1 });
    const loan = await t.run((ctx) => ctx.db.get(loanId));
    expect(loan).toMatchObject({ status: "cancelled", systemReason: "removed_by_admin" });
    expect(await t.query(api.tools.publicCatalog, {})).toEqual([]);
  });

  test("can view all loans and mark a Trusted Lender", async () => {
    const { ana, bo, admin, toolId } = await world();
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    expect(await admin.as.query(api.admin.allLoans, {})).toHaveLength(1);
    await admin.as.mutation(api.admin.setTrustedLender, { userId: ana.userId, trusted: true });
    const [tool] = await bo.as.query(api.tools.list, {});
    expect(tool.owner.trustedLender).toBe(true);
  });

  test("the role can only be granted from the CLI (internal function)", async () => {
    const { t, bo } = await world();
    // users.store takes no arguments, so a client cannot ask for a role.
    await bo.as.mutation(api.users.store, {});
    expect((await bo.as.query(api.users.me, {}))?.role).toBe("user");
    // Two-step CLI flow: look up by email, then grant by the immutable user id.
    const [match] = await t.query(internal.users.findByEmail, { email: "Bo.Borrower@example.com" });
    expect(match).toMatchObject({ userId: bo.userId, clerkSubject: "bo.borrower" });
    await t.mutation(internal.users.setRole, { userId: match.userId, role: "admin" });
    expect((await bo.as.query(api.users.me, {}))?.role).toBe("admin");
  });

  test("neighbors only ever see a given name, never an email, handle or surname", async () => {
    const { t, cy } = await world();
    // No name at all: "Neighbor", not the email's local part.
    const anon = t.withIdentity({ tokenIdentifier: "https://clerk.test|anon", subject: "anon", email: "ana.garcia+private@example.com" });
    await anon.mutation(api.users.store, {});
    expect(await anon.query(api.users.me, {})).toMatchObject({ name: "Neighbor", firstName: "Neighbor" });
    // Surname only: still "Neighbor" for other people.
    const garcia = t.withIdentity({ tokenIdentifier: "https://clerk.test|garcia", subject: "garcia", familyName: "Garcia", email: "g@example.com" });
    await garcia.mutation(api.users.store, {});
    await garcia.mutation(api.tools.create, { ...drill, name: "Ladder of G" });
    await anon.mutation(api.tools.create, { ...drill, name: "Tent of A" });
    // A legacy row whose stored name was derived from the email, before this fix.
    const legacy = await t.run((ctx) =>
      ctx.db.insert("users", { tokenIdentifier: "https://clerk.test|legacy", name: "luis.ortega", email: "luis.ortega@example.com", role: "user", trustedLender: false }),
    );
    await t.run((ctx) => ctx.db.insert("tools", { ownerId: legacy, name: "Legacy saw", category: "power_tools", condition: "good", description: "x" }));

    const seen = await cy.as.query(api.tools.list, {});
    const owners = Object.fromEntries(seen.map((tool) => [tool.name, tool.owner.firstName]));
    expect(owners["Ladder of G"]).toBe("Neighbor");
    expect(owners["Tent of A"]).toBe("Neighbor");
    expect(owners["Legacy saw"]).toBe("Neighbor");
    const json = JSON.stringify(seen);
    for (const leak of ["ana.garcia", "Garcia", "luis.ortega", "@"]) expect(json).not.toContain(leak);
  });

  test("a real given name that matches the email's local part is still shown", async () => {
    const { t, cy } = await world();
    const luis = t.withIdentity({ tokenIdentifier: "https://clerk.test|luis", subject: "luis", givenName: "Luis", name: "Luis Ortega", email: "luis@example.com" });
    await luis.mutation(api.users.store, {});
    await luis.mutation(api.tools.create, { ...drill, name: "Luis's ladder" });
    const tool = (await cy.as.query(api.tools.list, {})).find((x) => x.name === "Luis's ladder");
    expect(tool?.owner.firstName).toBe("Luis");
  });

  test("the admin user directory carries no email addresses", async () => {
    const { admin } = await world();
    const users = await admin.as.query(api.admin.listUsers, {});
    expect(JSON.stringify(users)).not.toContain("@");
  });
  test("the seed adopts fixtures created before seed keys instead of duplicating them", async () => {
    const t = setup();
    await t.mutation(internal.seed.demo, {});
    // Simulate an older seed run: strip the keys from its fixtures.
    await t.run(async (ctx) => {
      for (const tool of await ctx.db.query("tools").collect()) await ctx.db.patch(tool._id, { seedKey: undefined });
    });
    const before = await t.run(async (ctx) => ({ tools: (await ctx.db.query("tools").collect()).length, loans: (await ctx.db.query("loans").collect()).length }));
    await t.mutation(internal.seed.demo, {});
    const after = await t.run(async (ctx) => ({ tools: (await ctx.db.query("tools").collect()).length, loans: (await ctx.db.query("loans").collect()).length }));
    expect(after).toEqual(before);
  });
});
