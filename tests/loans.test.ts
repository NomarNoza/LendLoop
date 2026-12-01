import { beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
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

  test("rejects names that are too short", async () => {
    const { ana } = await world();
    await expectCode(ana.as.mutation(api.tools.create, { ...drill, name: " x " }), "INVALID_INPUT");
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
  test("each status change queues one minimal event for the right recipient", async () => {
    const { t, ana, bo, toolId } = await world();
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await ana.as.mutation(api.loans.approve, { loanId });

    const rows = await t.run((ctx) => ctx.db.query("outbox").collect());
    const events = rows.map((r) => JSON.parse(r.body));
    expect(events.map((e) => [e.type, e.recipient.role, e.recipient.firstName])).toEqual([
      ["loan.requested", "lender", "Ana"],
      ["loan.approved", "borrower", "Bo"],
    ]);

    const payload = events[0];
    expect(Object.keys(payload).sort()).toEqual(["eventId", "loan", "occurredAt", "recipient", "tool", "type"]);
    expect(Object.keys(payload.tool)).toEqual(["name"]);
    expect(Object.keys(payload.recipient).sort()).toEqual(["email", "firstName", "role"]);
    // No user ids, token identifiers or descriptions leave Convex.
    expect(rows[0].body).not.toContain(bo.userId);
    expect(rows[0].body).not.toContain("clerk.test");
    expect(rows[0].body).not.toContain(drill.description);
  });
});
