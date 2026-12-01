/**
 * RBAC is enforced in Convex functions, not in the UI. Each test calls the
 * backend directly as a different identity and checks it is refused.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { day, drill, expectCode, setup, signIn } from "./setup";

vi.stubEnv("N8N_LOAN_EVENTS_URL", "");
// Loan changes schedule outbox deliveries; keep them from running on real timers.
beforeEach(() => {
  vi.useFakeTimers();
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

  test("an email address never becomes the public display name", async () => {
    const { t, cy, toolId } = await world();
    const anon = t.withIdentity({ tokenIdentifier: "https://clerk.test|anon", subject: "anon", email: "ana.garcia+private@example.com" });
    await anon.mutation(api.users.store, {});
    const me = await anon.query(api.users.me, {});
    expect(me).toMatchObject({ name: "Neighbor", firstName: "Neighbor" });
    // And other users only ever see first names, never handles.
    await anon.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    expect(JSON.stringify(await cy.as.query(api.tools.list, {}))).not.toContain("ana.garcia");
  });
});
