/**
 * The n8n integration in both directions: signatures, replay protection,
 * the claim/result protocol, paging, and outbox delivery with retries.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { LEASE_MS } from "../convex/automation";
import { hmacSha256Hex, inboundStringToSign, outboundStringToSign, verifySignature } from "../convex/lib/hmac";
import { ATTEMPT_LEASE_MS, MAX_ATTEMPTS } from "../convex/notifications";
import { day, drill, setup, signIn, type T } from "./setup";

const INBOUND = "test-convex-inbound-secret";
const OUTBOUND = "test-n8n-inbound-secret";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("CONVEX_INBOUND_SECRET", INBOUND);
  vi.stubEnv("N8N_INBOUND_SECRET", OUTBOUND);
  vi.stubEnv("N8N_LOAN_EVENTS_URL", "https://n8n.test/webhook/lendloop-loan-events");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Mirrors what the n8n signing Code nodes do. `path` may include a query string. */
async function signedFetch(
  t: T,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  opts: { secret?: string; timestamp?: number; signPath?: string; rawBody?: string } = {},
) {
  const raw = opts.rawBody ?? (body === undefined ? "" : JSON.stringify(body));
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const sig = await hmacSha256Hex(opts.secret ?? INBOUND, inboundStringToSign(ts, method, opts.signPath ?? path, raw));
  return t.fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-lendloop-timestamp": ts, "x-lendloop-signature": `sha256=${sig}` },
    body: method === "GET" ? undefined : raw,
  });
}
const post = async (t: T, path: string, body: unknown) => (await signedFetch(t, "POST", path, body)).json();

/** Loans that went overdue yesterday. Inserted directly: the API refuses past dates. */
async function overdueWorld(count = 1) {
  const t = setup();
  const ana = await signIn(t, "Ana Lender");
  const bo = await signIn(t, "Bo Borrower");
  const toolId = await ana.as.mutation(api.tools.create, drill);
  const loanIds: Id<"loans">[] = [];
  for (let i = 0; i < count; i++) {
    loanIds.push(
      await t.run((ctx) =>
        ctx.db.insert("loans", {
          toolId,
          lenderId: ana.userId,
          borrowerId: bo.userId,
          startDate: day(-5),
          endDate: day(-1),
          status: "approved",
          decidedAt: Date.now(),
        }),
      ),
    );
  }
  return { t, ana, bo, toolId, loanId: loanIds[0], loanIds };
}

describe("n8n -> Convex signature checks", () => {
  test("rejects unsigned, wrongly signed, stale and replayed-to-another-path requests", async () => {
    const { t } = await overdueWorld();
    expect((await t.fetch("/n8n/overdue-loans", { method: "GET" })).status).toBe(401);
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans", undefined, { secret: "wrong" })).status).toBe(401);

    const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans", undefined, { timestamp: tenMinutesAgo })).status).toBe(401);

    // A valid signature for /claim is useless on /result.
    const res = await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: "x" }, { signPath: "/n8n/reminders/claim" });
    expect(res.status).toBe(401);
    // The query string is signed too: a signature for page 1 can't fetch another page.
    const paged = await signedFetch(t, "GET", "/n8n/overdue-loans?cursor=abc", undefined, { signPath: "/n8n/overdue-loans" });
    expect(paged.status).toBe(401);
  });

  test("fails closed when the secret is not configured", async () => {
    const { t } = await overdueWorld();
    vi.stubEnv("CONVEX_INBOUND_SECRET", "");
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans")).status).toBe(503);
  });

  test("validates the body and caps its size in bytes", async () => {
    const { t } = await overdueWorld();
    expect((await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: "k", claimToken: "x", status: "maybe" })).status).toBe(400);
    expect((await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey: "reminder:nope:2026-01-01", runId: "r" })).status).toBe(400);
    // 6,000 three-byte characters: 18 KB of UTF-8 but only 6,000 UTF-16 units.
    const big = JSON.stringify({ message: "€".repeat(6000) });
    expect((await signedFetch(t, "POST", "/n8n/workflow-errors", undefined, { rawBody: big })).status).toBe(413);
  });
});

describe("overdue reminders (workflow 2)", () => {
  test("returns only the fields a reminder needs", async () => {
    const { t, loanId } = await overdueWorld();
    const res = await signedFetch(t, "GET", "/n8n/overdue-loans");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.isDone).toBe(true);
    expect(data.loans).toEqual([
      {
        loanId,
        reminderKey: `reminder:${loanId}:${day(0)}`,
        toolName: "Cordless drill",
        dueDate: day(-1),
        daysOverdue: 1,
        borrower: { firstName: "Bo", email: "bo.borrower@example.com" },
      },
    ]);
  });

  test("pages by cursor, so no loan is starved however many are overdue", async () => {
    const { t } = await overdueWorld(150);
    const first = await (await signedFetch(t, "GET", "/n8n/overdue-loans")).json();
    expect(first.loans).toHaveLength(100);
    expect(first.isDone).toBe(false);
    const path = `/n8n/overdue-loans?cursor=${encodeURIComponent(first.cursor)}`;
    const second = await (await signedFetch(t, "GET", path)).json();
    expect(second.loans).toHaveLength(50);
    expect(second.isDone).toBe(true);
  });

  test("claim + result is idempotent: a retried run never sends twice", async () => {
    const { t, bo, loanId } = await overdueWorld();
    const reminderKey = `reminder:${loanId}:${day(0)}`;

    const first = await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-1" });
    expect(first).toMatchObject({ claimed: true });
    // The same run retrying its claim (lost HTTP response) gets the same lease back...
    expect(await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-1" })).toEqual(first);
    // ...while a different run is told to skip.
    expect(await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-2" })).toEqual({ claimed: false, reason: "in_progress" });

    const result = { reminderKey, claimToken: first.claimToken, status: "sent", channel: "mock" };
    expect(await post(t, "/n8n/reminders/result", result)).toEqual({ duplicate: false, ignored: null });
    expect(await post(t, "/n8n/reminders/result", result)).toEqual({ duplicate: true, ignored: null });
    expect(await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-3" })).toEqual({ claimed: false, reason: "already_sent" });

    expect(await t.run((ctx) => ctx.db.query("automationEvents").collect())).toHaveLength(1);
    expect((await (await signedFetch(t, "GET", "/n8n/overdue-loans")).json()).loans).toHaveLength(0);
    const [mine] = await bo.as.query(api.loans.myRequests, {});
    expect(mine._id).toBe(loanId);
    expect(mine.activity).toMatchObject([{ kind: "overdue_reminder", status: "sent", channel: "mock" }]);
  });

  test("a late failure from an expired run can't cancel the current run's claim", async () => {
    const { t, loanId } = await overdueWorld();
    const reminderKey = `reminder:${loanId}:${day(0)}`;
    const a = await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-a" });
    vi.advanceTimersByTime(LEASE_MS + 60_000);
    const b = await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-b" });
    expect(b.claimed).toBe(true);

    const late = await post(t, "/n8n/reminders/result", { reminderKey, claimToken: a.claimToken, status: "failed", error: "timeout" });
    expect(late).toEqual({ duplicate: false, ignored: "stale_claim" });
    // B still holds the lease, so a third run can't jump in.
    expect(await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-c" })).toEqual({ claimed: false, reason: "in_progress" });
    // But a "sent" from A is honored: that message did go out.
    expect(await post(t, "/n8n/reminders/result", { reminderKey, claimToken: a.claimToken, status: "sent" })).toEqual({ duplicate: false, ignored: null });
  });

  test("a failed reminder can be claimed again by a later run", async () => {
    const { t, loanId } = await overdueWorld();
    const reminderKey = `reminder:${loanId}:${day(0)}`;
    const a = await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-a" });
    await post(t, "/n8n/reminders/result", { reminderKey, claimToken: a.claimToken, status: "failed", error: "SMTP down" });
    expect((await post(t, "/n8n/reminders/claim", { reminderKey, runId: "run-b" })).claimed).toBe(true);
  });

  test("only today's key can be claimed (no cross-midnight or future-dated reminders)", async () => {
    const { t, loanId } = await overdueWorld();
    for (const d of [day(-1), day(1)]) {
      expect(await post(t, "/n8n/reminders/claim", { reminderKey: `reminder:${loanId}:${d}`, runId: "r" })).toEqual({
        claimed: false,
        reason: "stale_date",
      });
    }
  });

  test("a loan returned before the reminder is not claimed", async () => {
    const { t, ana, loanId } = await overdueWorld();
    await ana.as.mutation(api.loans.markReturned, { loanId });
    expect(await post(t, "/n8n/reminders/claim", { reminderKey: `reminder:${loanId}:${day(0)}`, runId: "r" })).toEqual({
      claimed: false,
      reason: "not_overdue",
    });
  });

  test("results require a prior claim", async () => {
    const { t, loanId } = await overdueWorld();
    const res = await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: `reminder:${loanId}:${day(0)}`, claimToken: "x", status: "sent" });
    expect(res.status).toBe(404);
  });
});

describe("request notifications (workflow 1)", () => {
  async function requestWorld() {
    const t = setup();
    const ana = await signIn(t, "Ana Lender");
    const bo = await signIn(t, "Bo Borrower");
    const toolId = await ana.as.mutation(api.tools.create, drill);
    return { t, ana, bo, toolId };
  }

  test("delivers a signed payload that n8n can verify", async () => {
    const { t, bo, toolId } = await requestWorld();
    const calls: { headers: Headers; body: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      calls.push({ headers: new Headers(init.headers), body: String(init.body) });
      return new Response("ok", { status: 200 });
    });

    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(calls).toHaveLength(1);
    const { headers, body } = calls[0];
    const verdict = await verifySignature({
      secret: OUTBOUND,
      timestamp: headers.get("x-lendloop-timestamp"),
      signature: headers.get("x-lendloop-signature"),
      stringToSign: (ts) => outboundStringToSign(ts, body),
      nowMs: Date.now(),
    });
    expect(verdict).toEqual({ ok: true });
    expect(headers.get("x-lendloop-event-id")).toBe(JSON.parse(body).eventId);

    const [row] = await t.run((ctx) => ctx.db.query("outbox").collect());
    expect(row).toMatchObject({ status: "sent", attempts: 1 });
  });

  test("retries with backoff, then fails visibly; an admin can re-queue it", async () => {
    const { t, bo, toolId } = await requestWorld();
    const admin = await signIn(t, "Ada Admin", "admin");
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return new Response("down", { status: 503 });
    });

    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls).toBe(MAX_ATTEMPTS);

    const health = await admin.as.query(api.admin.automationHealth, {});
    expect(health.failedDeliveries).toHaveLength(1);
    expect(health.failedDeliveries[0]).toMatchObject({ attempts: MAX_ATTEMPTS, lastError: "n8n responded HTTP 503" });

    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    await admin.as.mutation(api.admin.retryDelivery, { outboxId: health.failedDeliveries[0]._id as Id<"outbox"> });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await admin.as.query(api.admin.automationHealth, {})).failedDeliveries).toHaveLength(0);
  });

  test("the sweeper re-queues a delivery whose action died mid-flight", async () => {
    const { t, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    const [row] = await t.run((ctx) => ctx.db.query("outbox").collect());
    // Simulate the action dying after taking its lease: the scheduled run is gone.
    await t.mutation(internal.notifications.beginAttempt, { outboxId: row._id });
    expect(await t.mutation(internal.notifications.sweep, {})).toEqual({ requeued: 0 });

    vi.advanceTimersByTime(ATTEMPT_LEASE_MS + 1_000);
    expect(await t.mutation(internal.notifications.sweep, {})).toEqual({ requeued: 1 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await t.run((ctx) => ctx.db.get(row._id)))?.status).toBe("sent");
  });

  test("claim/result protocol is idempotent per eventId and shows on the loan", async () => {
    const { t, ana, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    const [row] = await t.run((ctx) => ctx.db.query("outbox").collect());

    const claim = await post(t, "/n8n/notifications/claim", { eventId: row.eventId, runId: "exec-1" });
    expect(claim).toMatchObject({ claimed: true });
    expect(await post(t, "/n8n/notifications/claim", { eventId: row.eventId, runId: "exec-2" })).toEqual({ claimed: false, reason: "in_progress" });

    const body = { eventId: row.eventId, claimToken: claim.claimToken, status: "sent", channel: "mock" };
    expect(await post(t, "/n8n/notifications/result", body)).toEqual({ duplicate: false, ignored: null });
    expect(await post(t, "/n8n/notifications/result", body)).toEqual({ duplicate: true, ignored: null });
    expect(await post(t, "/n8n/notifications/claim", { eventId: row.eventId, runId: "exec-3" })).toEqual({ claimed: false, reason: "already_sent" });
    expect((await signedFetch(t, "POST", "/n8n/notifications/claim", { eventId: "unknown", runId: "r" })).status).toBe(404);

    const [incoming] = await ana.as.query(api.loans.incoming, {});
    expect(incoming.activity).toMatchObject([{ kind: "request_notification", status: "sent" }]);
  });

  test("a delayed 'new request' isn't delivered after the borrower cancelled", async () => {
    const { t, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await bo.as.mutation(api.loans.cancel, { loanId });
    const rows = await t.run((ctx) => ctx.db.query("outbox").collect());
    const requested = rows.find((r) => r.type === "loan.requested")!;
    const cancelled = rows.find((r) => r.type === "loan.cancelled")!;
    expect(await post(t, "/n8n/notifications/claim", { eventId: requested.eventId, runId: "r" })).toEqual({ claimed: false, reason: "superseded" });
    expect((await post(t, "/n8n/notifications/claim", { eventId: cancelled.eventId, runId: "r" })).claimed).toBe(true);
  });
});

describe("error workflow (workflow 3)", () => {
  test("records each failed execution once and surfaces it to admins", async () => {
    const t = setup();
    const admin = await signIn(t, "Ada Admin", "admin");
    const body = { executionId: "1234", workflow: "LendLoop - Overdue reminders", node: "Send reminder", message: "timeout" };
    await signedFetch(t, "POST", "/n8n/workflow-errors", body);
    await signedFetch(t, "POST", "/n8n/workflow-errors", body);
    const { workflowErrors } = await admin.as.query(api.admin.automationHealth, {});
    expect(workflowErrors).toHaveLength(1);
    expect(workflowErrors[0].detail).toBe("LendLoop - Overdue reminders › Send reminder: timeout");
  });
});
