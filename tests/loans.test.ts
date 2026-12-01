import { beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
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
  const cy = await signIn(t, "Cy Neighbor");
  const toolId = await ana.as.mutation(api.tools.create, drill);
  return { t, ana, bo, cy, toolId };
}

describe("date validation", () => {
  test("rejects past, reversed, too long and malformed ranges", async () => {
    const { bo, toolId } = await world();
    const bad = [
      { startDate: day(-1), endDate: day(1) },
      { startDate: day(3), endDate: day(1) },
      { startDate: day(1), endDate: day(40) },
      { startDate: "2026-02-30", endDate: "2026-03-01" },
      { startDate: "tomorrow", endDate: day(2) },
    ];
    for (const range of bad) {
      await expectCode(bo.as.mutation(api.loans.request, { toolId, ...range }), "INVALID_INPUT");
    }
  });

  test("rejects names that are too short and blank descriptions", async () => {
    const { ana } = await world();
    await expectCode(ana.as.mutation(api.tools.create, { ...drill, name: " x " }), "INVALID_INPUT");
    await expectCode(ana.as.mutation(api.tools.create, { ...drill, description: "   " }), "INVALID_INPUT");
  });
});

describe("state machine", () => {
  test("a request can only be decided once", async () => {
    const { ana, bo, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await ana.as.mutation(api.loans.decline, { loanId });
    await expectCode(ana.as.mutation(api.loans.approve, { loanId }), "CONFLICT");
    await expectCode(bo.as.mutation(api.loans.cancel, { loanId }), "CONFLICT");
  });

  test("only approved loans can be returned", async () => {
    const { ana, bo, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await expectCode(ana.as.mutation(api.loans.markReturned, { loanId }), "CONFLICT");
  });

  test("one pending request per borrower and tool", async () => {
    const { bo, toolId } = await world();
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await expectCode(bo.as.mutation(api.loans.request, { toolId, startDate: day(5), endDate: day(6) }), "CONFLICT");
  });

  test("approving declines overlapping requests and blocks new ones", async () => {
    const { t, ana, bo, cy, toolId } = await world();
    const boLoan = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(3) });
    const cyLoan = await cy.as.mutation(api.loans.request, { toolId, startDate: day(2), endDate: day(4) });
    await ana.as.mutation(api.loans.approve, { loanId: boLoan });

    expect(await t.run((ctx) => ctx.db.get(cyLoan))).toMatchObject({ status: "declined", systemReason: "dates_taken" });
    await expectCode(cy.as.mutation(api.loans.request, { toolId, startDate: day(3), endDate: day(5) }), "CONFLICT");
    await cy.as.mutation(api.loans.request, { toolId, startDate: day(4), endDate: day(5) });
  });

  test("availability follows the loan and the owner can't delete a tool that is out", async () => {
    const { t, ana, bo, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(0), endDate: day(2) });
    await ana.as.mutation(api.loans.approve, { loanId });

    const [listed] = await bo.as.query(api.tools.list, {});
    expect(listed.availability.status).toBe("on_loan");
    expect(await t.query(api.tools.publicCatalog, {})).toEqual([]);
    await expectCode(ana.as.mutation(api.tools.remove, { toolId }), "CONFLICT");

    await ana.as.mutation(api.loans.markReturned, { loanId });
    const [after] = await bo.as.query(api.tools.list, {});
    expect(after.availability.status).toBe("available");
  });

  test("category filter", async () => {
    const { ana, bo } = await world();
    await ana.as.mutation(api.tools.create, { ...drill, name: "Tent", category: "camping" });
    const camping = await bo.as.query(api.tools.list, { category: "camping" });
    expect(camping.map((t) => t.name)).toEqual(["Tent"]);
  });
});

describe("outbox events", () => {
  test("each status change queues one event, delivered with a minimal payload", async () => {
    const { t, ana, bo, toolId } = await world();
    const bodies: string[] = [];
    vi.stubEnv("N8N_LOAN_EVENTS_URL", "https://n8n.test/hook");
    vi.stubEnv("N8N_INBOUND_SECRET", "s");
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await ana.as.mutation(api.loans.approve, { loanId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.unstubAllGlobals();

    const events = bodies.map((b) => JSON.parse(b));
    expect(events.map((e) => [e.type, e.recipient.role, e.recipient.firstName]).sort()).toEqual([
      ["loan.approved", "borrower", "Bo"],
      ["loan.requested", "lender", "Ana"],
    ]);
    const payload = events[0];
    expect(Object.keys(payload).sort()).toEqual(["eventId", "loan", "recipient", "tool", "type"]);
    expect(Object.keys(payload.loan).sort()).toEqual(["endDate", "startDate"]);
    expect(Object.keys(payload.tool)).toEqual(["name"]);
    expect(Object.keys(payload.recipient).sort()).toEqual(["email", "firstName", "role"]);
    // No user ids, token identifiers or descriptions leave Convex.
    for (const body of bodies) {
      expect(body).not.toContain(bo.userId);
      expect(body).not.toContain("clerk.test");
      expect(body).not.toContain(drill.description);
    }
  });
});

describe("loans that are out, upcoming or overdue", () => {
  async function overdueLoan() {
    const w = await world();
    const loanId = await w.t.run((ctx) =>
      ctx.db.insert("loans", {
        toolId: w.toolId,
        lenderId: w.ana.userId,
        borrowerId: w.bo.userId,
        startDate: day(-5),
        endDate: day(-1),
        status: "approved",
      }),
    );
    return { ...w, loanId };
  }

  test("an overdue loan that isn't back blocks new loans starting today", async () => {
    const { ana, cy, toolId } = await overdueLoan();
    await expectCode(cy.as.mutation(api.loans.request, { toolId, startDate: day(0), endDate: day(1) }), "CONFLICT");
    // A future booking is still possible.
    const later = await cy.as.mutation(api.loans.request, { toolId, startDate: day(3), endDate: day(4) });
    await ana.as.mutation(api.loans.approve, { loanId: later });
  });

  test("approval also respects an unreturned overdue loan", async () => {
    const { t, ana, cy, toolId } = await overdueLoan();
    const sneaky = await t.run((ctx) =>
      ctx.db.insert("loans", { toolId, lenderId: ana.userId, borrowerId: cy.userId, startDate: day(0), endDate: day(1), status: "pending" }),
    );
    await expectCode(ana.as.mutation(api.loans.approve, { loanId: sneaky }), "CONFLICT");
  });

  test("availability lists the loan that is still out as booked through today", async () => {
    const { cy } = await overdueLoan();
    const [tool] = await cy.as.query(api.tools.list, {});
    expect(tool.availability.status).toBe("on_loan");
    expect(tool.availability.booked).toEqual([{ startDate: day(-5), endDate: day(0) }]);
  });

  test("a future approved loan can't be marked returned, but the borrower can cancel it", async () => {
    const { ana, bo, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(5), endDate: day(6) });
    await ana.as.mutation(api.loans.approve, { loanId });
    await expectCode(ana.as.mutation(api.loans.markReturned, { loanId }), "CONFLICT");
    await bo.as.mutation(api.loans.cancel, { loanId });
  });

  test("a started loan can't be cancelled by the borrower", async () => {
    const { ana, bo, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(0), endDate: day(2) });
    await ana.as.mutation(api.loans.approve, { loanId });
    await expectCode(bo.as.mutation(api.loans.cancel, { loanId }), "CONFLICT");
  });

  test("a tool accepts a bounded number of open requests", async () => {
    const { t, ana, toolId } = await world();
    for (let i = 0; i < 25; i++) {
      const n = await signIn(t, `Neighbor ${i}`);
      await n.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    }
    const late = await signIn(t, "Late Comer");
    await expectCode(late.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) }), "CONFLICT");
    // Removing the listing cancels them all in one transaction.
    expect(await ana.as.mutation(api.tools.remove, { toolId })).toEqual({ cancelledRequests: 25 });
  });

  test("the server's clock decides; the client's signal only triggers a refresh", async () => {
    const { t, bo, cy, ana, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await ana.as.mutation(api.loans.approve, { loanId });
    // A device whose clock is a day ahead (or behind) changes nothing.
    for (const d of [day(-1), day(0), day(1)]) {
      expect((await cy.as.query(api.tools.list, { refresh: d }))[0].availability.status).toBe("available");
      expect(await t.query(api.tools.publicCatalog, { refresh: d })).toHaveLength(1);
    }
    // When the server's day actually changes, the same query (new refresh signal) sees it.
    const tomorrow = day(1);
    vi.setSystemTime(new Date(`${tomorrow}T00:00:05Z`));
    expect((await cy.as.query(api.tools.list, { refresh: tomorrow }))[0].availability.status).toBe("on_loan");
    expect(await t.query(api.tools.publicCatalog, { refresh: tomorrow })).toEqual([]);
  });

  test("open loans are always listed, however much newer history exists", async () => {
    const { t, ana, bo, toolId } = await world();
    const out = await t.run((ctx) =>
      ctx.db.insert("loans", { toolId, lenderId: ana.userId, borrowerId: bo.userId, startDate: day(-2), endDate: day(2), status: "approved" }),
    );
    for (let i = 0; i < 120; i++) {
      await t.run((ctx) =>
        ctx.db.insert("loans", { toolId, lenderId: ana.userId, borrowerId: bo.userId, startDate: day(-40), endDate: day(-39), status: "returned" }),
      );
    }
    const incoming = await ana.as.query(api.loans.incoming, {});
    expect(incoming.some((l) => l._id === out && l.status === "approved")).toBe(true);
    expect(incoming.filter((l) => l.status === "returned")).toHaveLength(50);
    expect((await bo.as.query(api.loans.myRequests, {})).some((l) => l._id === out)).toBe(true);
  });

  test("filters run before the limit (category, admin overdue)", async () => {
    const { t, ana, bo, toolId } = await world();
    const tent = await ana.as.mutation(api.tools.create, { ...drill, name: "Old tent", category: "camping" });
    for (let i = 0; i < 205; i++) await ana.as.mutation(api.tools.create, { ...drill, name: `Drill ${i}` });
    expect((await bo.as.query(api.tools.list, { category: "camping" })).map((x) => x._id)).toEqual([tent]);

    const admin = await signIn(t, "Ada Admin", "admin");
    const overdue = await t.run((ctx) =>
      ctx.db.insert("loans", { toolId, lenderId: ana.userId, borrowerId: bo.userId, startDate: day(-9), endDate: day(-8), status: "approved" }),
    );
    for (let i = 0; i < 205; i++) {
      await t.run((ctx) =>
        ctx.db.insert("loans", { toolId: tent, lenderId: ana.userId, borrowerId: bo.userId, startDate: day(5), endDate: day(6), status: "pending" }),
      );
    }
    const rows = await admin.as.query(api.admin.allLoans, { overdueOnly: true });
    expect(rows.map((r) => r._id)).toEqual([overdue]);
  });
});
