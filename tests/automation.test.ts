/**
 * The n8n integration in both directions: signatures, replay protection,
 * idempotent write-backs, and outbox delivery with retries.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  hmacSha256Hex,
  inboundStringToSign,
  outboundStringToSign,
  verifySignature,
} from "../convex/lib/hmac";
import { MAX_ATTEMPTS } from "../convex/notifications";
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

/** Mirrors what the n8n "Sign request" Code node does. */
async function signedFetch(
  t: T,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  opts: { secret?: string; timestamp?: number; signPath?: string } = {},
) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const sig = await hmacSha256Hex(opts.secret ?? INBOUND, inboundStringToSign(ts, method, opts.signPath ?? path, raw));
  return t.fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-lendloop-timestamp": ts, "x-lendloop-signature": `sha256=${sig}` },
    body: method === "GET" ? undefined : raw,
  });
}

/** One loan that went overdue yesterday. Inserted directly: the API refuses past dates. */
async function overdueWorld() {
  const t = setup();
  const ana = await signIn(t, "Ana Lender");
  const bo = await signIn(t, "Bo Borrower");
  const toolId = await ana.as.mutation(api.tools.create, drill);
  const loanId = await t.run((ctx) =>
    ctx.db.insert("loans", {
      toolId,
      lenderId: ana.userId,
      borrowerId: bo.userId,
      startDate: day(-5),
      endDate: day(-1),
      status: "approved",
      decidedAt: Date.now(),
    }),
  );
  return { t, ana, bo, toolId, loanId };
}

describe("n8n -> Convex signature checks", () => {
  test("rejects unsigned, wrongly signed, stale and replayed-to-another-path requests", async () => {
    const { t } = await overdueWorld();
    expect((await t.fetch("/n8n/overdue-loans", { method: "GET" })).status).toBe(401);
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans", undefined, { secret: "wrong" })).status).toBe(401);

    const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans", undefined, { timestamp: tenMinutesAgo })).status).toBe(401);

    // A valid signature for /claim is useless on /result.
    const res = await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: "x", status: "sent" }, { signPath: "/n8n/reminders/claim" });
    expect(res.status).toBe(401);
  });

  test("fails closed when the secret is not configured", async () => {
    const { t } = await overdueWorld();
    vi.stubEnv("CONVEX_INBOUND_SECRET", "");
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans")).status).toBe(503);
  });

  test("validates the body", async () => {
    const { t } = await overdueWorld();
    expect((await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: "k", status: "maybe" })).status).toBe(400);
    expect((await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey: "reminder:nope:2026-01-01" })).status).toBe(400);
  });
});

describe("overdue reminders (workflow 2)", () => {
  test("returns only the fields a reminder needs", async () => {
    const { t, loanId } = await overdueWorld();
    const res = await signedFetch(t, "GET", "/n8n/overdue-loans");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.count).toBe(1);
    expect(data.loans[0]).toEqual({
      loanId,
      reminderKey: `reminder:${loanId}:${day(0)}`,
      toolName: "Cordless drill",
      dueDate: day(-1),
      daysOverdue: 1,
      borrower: { firstName: "Bo", email: "bo.borrower@example.com" },
    });
  });

  test("claim + result is idempotent: a retried run never sends twice", async () => {
    const { t, bo, loanId } = await overdueWorld();
    const { loans } = await (await signedFetch(t, "GET", "/n8n/overdue-loans")).json();
    const reminderKey = loans[0].reminderKey;

    expect(await (await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey })).json()).toEqual({ claimed: true, reason: null });
    // A parallel or retried run is told to skip while the first one holds the lease.
    expect(await (await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey })).json()).toEqual({ claimed: false, reason: "in_progress" });

    const result = { reminderKey, status: "sent", channel: "mock" };
    expect(await (await signedFetch(t, "POST", "/n8n/reminders/result", result)).json()).toEqual({ duplicate: false });
    expect(await (await signedFetch(t, "POST", "/n8n/reminders/result", result)).json()).toEqual({ duplicate: true });
    expect(await (await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey })).json()).toEqual({ claimed: false, reason: "already_sent" });

    const rows = await t.run((ctx) => ctx.db.query("automationEvents").collect());
    expect(rows).toHaveLength(1);
    // Already reminded today, so the next fetch skips it.
    expect((await (await signedFetch(t, "GET", "/n8n/overdue-loans")).json()).count).toBe(0);
    // The borrower sees it on the loan (bonus).
    const [mine] = await bo.as.query(api.loans.myRequests, {});
    expect(mine._id).toBe(loanId);
    expect(mine.overdue).toBe(true);
    expect(mine.activity).toMatchObject([{ kind: "overdue_reminder", status: "sent", channel: "mock" }]);
  });

  test("a failed reminder can be claimed again; a stale claim expires", async () => {
    const { t, loanId } = await overdueWorld();
    const reminderKey = `reminder:${loanId}:${day(0)}`;
    await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey });
    await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey, status: "failed", error: "SMTP down" });
    expect((await (await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey })).json()).claimed).toBe(true);

    vi.advanceTimersByTime(16 * 60_000);
    expect((await (await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey })).json()).claimed).toBe(true);
  });

  test("a loan returned before the reminder is not claimed", async () => {
    const { t, ana, loanId } = await overdueWorld();
    await ana.as.mutation(api.loans.markReturned, { loanId });
    const res = await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey: `reminder:${loanId}:${day(0)}` });
    expect(await res.json()).toEqual({ claimed: false, reason: "not_overdue" });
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

  test("the notification write-back is idempotent per eventId", async () => {
    const { t, ana, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    const [row] = await t.run((ctx) => ctx.db.query("outbox").collect());

    const claim = { eventId: row.eventId };
    expect(await (await signedFetch(t, "POST", "/n8n/notifications/claim", claim)).json()).toEqual({ claimed: true, reason: null });
    expect(await (await signedFetch(t, "POST", "/n8n/notifications/claim", claim)).json()).toEqual({ claimed: false, reason: "in_progress" });

    const body = { eventId: row.eventId, status: "sent", channel: "mock" };
    expect((await signedFetch(t, "POST", "/n8n/notifications/result", body)).status).toBe(200);
    expect(await (await signedFetch(t, "POST", "/n8n/notifications/claim", claim)).json()).toEqual({ claimed: false, reason: "already_sent" });
    expect(await (await signedFetch(t, "POST", "/n8n/notifications/result", body)).json()).toEqual({ duplicate: true });
    expect((await signedFetch(t, "POST", "/n8n/notifications/result", { ...body, eventId: "unknown" })).status).toBe(404);

    const [incoming] = await ana.as.query(api.loans.incoming, {});
    expect(incoming.activity).toMatchObject([{ kind: "request_notification", status: "sent" }]);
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
