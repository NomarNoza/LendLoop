/**
 * The n8n integration in both directions: signatures, replay protection,
 * the claim / deliver / result protocol, paging, and outbox delivery.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { LEASE_MS } from "../convex/automation";
import { hmacSha256Hex, withBody } from "../convex/lib/hmac";
import { ATTEMPT_LEASE_MS, MAX_ATTEMPTS } from "../convex/notifications";
import { day, drill, pinClock, setup, signIn, type T } from "./setup";

const INBOUND = "test-convex-inbound-secret";
const OUTBOUND = "test-n8n-inbound-secret";
const enc = new TextEncoder();

beforeEach(() => {
  pinClock();
  vi.stubEnv("CONVEX_INBOUND_SECRET", INBOUND);
  vi.stubEnv("N8N_INBOUND_SECRET", OUTBOUND);
  vi.stubEnv("N8N_LOAN_EVENTS_URL", "https://n8n.test/webhook/lendloop-loan-events");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Mirrors the n8n Code nodes: HMAC over `${ts}.${METHOD}.${pathAndQuery}.` + exact body bytes. */
async function signedFetch(
  t: T,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  opts: { secret?: string; timestamp?: number; signPath?: string; rawBytes?: Uint8Array<ArrayBuffer> } = {},
) {
  const bytes = opts.rawBytes ?? enc.encode(body === undefined ? "" : JSON.stringify(body));
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const sig = await hmacSha256Hex(opts.secret ?? INBOUND, withBody(`${ts}.${method}.${opts.signPath ?? path}.`, bytes));
  return t.fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-lendloop-timestamp": ts, "x-lendloop-signature": `sha256=${sig}` },
    body: method === "GET" ? undefined : bytes,
  });
}
const post = async (t: T, path: string, body: unknown) => (await signedFetch(t, "POST", path, body)).json();

/** The workflow's acknowledgement, as WF1 sends it. */
const ack = (body: unknown = { ok: true }) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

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
        ctx.db.insert("loans", { toolId, lenderId: ana.userId, borrowerId: bo.userId, startDate: day(-5), endDate: day(-1), status: "approved" }),
      ),
    );
  }
  return { t, ana, bo, toolId, loanId: loanIds[0], loanIds, key: `reminder:${loanIds[0]}:${day(0)}` };
}

describe("signatures", () => {
  test("HMAC matches an independently computed test vector", async () => {
    // Computed with Python's hmac module, not with this codebase.
    expect(await hmacSha256Hex("test-vector-secret", '1700000000.POST./n8n/reminders/claim.{"reminderKey":"k"}')).toBe(
      "e6034c91dd743fb2b475fffd6ab7673c7d52b4e6944545bb53ec45e15eee0823",
    );
    // Over raw bytes, a UTF-8 BOM is part of what's signed (it is not decoded away first).
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
    expect(await hmacSha256Hex("test-vector-secret", withBody("1700000000.", bom))).toBe(
      "317f542ed98046166f50db8c1cf9b3e6aa4c08b85398af40d432716475c5f223",
    );
  });

  test("rejects unsigned, wrongly signed, stale, path-replayed and page-replayed requests", async () => {
    const { t } = await overdueWorld();
    expect((await t.fetch("/n8n/overdue-loans", { method: "GET" })).status).toBe(401);
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans", undefined, { secret: "wrong" })).status).toBe(401);
    const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans", undefined, { timestamp: tenMinutesAgo })).status).toBe(401);
    const res = await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: "x" }, { signPath: "/n8n/reminders/claim" });
    expect(res.status).toBe(401);
    const paged = await signedFetch(t, "GET", "/n8n/overdue-loans?cursor=abc", undefined, { signPath: "/n8n/overdue-loans" });
    expect(paged.status).toBe(401);
  });

  test("signatures cover the raw bytes: a BOM changes the body", async () => {
    const t = setup();
    const ts = String(Math.floor(Date.now() / 1000));
    const plain = enc.encode('{"executionId":"1","workflow":"w","message":"m"}');
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);
    const send = async (signed: Uint8Array<ArrayBuffer>, sent: Uint8Array<ArrayBuffer>) => {
      const sig = await hmacSha256Hex(INBOUND, withBody(`${ts}.POST./n8n/workflow-errors.`, signed));
      return t.fetch("/n8n/workflow-errors", { method: "POST", headers: { "x-lendloop-timestamp": ts, "x-lendloop-signature": `sha256=${sig}` }, body: sent });
    };
    // Signed without a BOM, sent with one: a decode-then-verify server would accept this. Raw bytes don't.
    expect((await send(plain, withBom)).status).toBe(401);
    // Signed and sent with the BOM: valid, and the JSON still parses.
    expect((await send(withBom, withBom)).status).toBe(200);
  });

  test("fails closed without a secret; validates bodies; caps size in bytes", async () => {
    const { t } = await overdueWorld();
    vi.stubEnv("CONVEX_INBOUND_SECRET", "");
    expect((await signedFetch(t, "GET", "/n8n/overdue-loans")).status).toBe(503);
    vi.stubEnv("CONVEX_INBOUND_SECRET", INBOUND);
    expect((await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: "k", claimToken: "x", status: "maybe" })).status).toBe(400);
    expect((await signedFetch(t, "POST", "/n8n/reminders/claim", { reminderKey: "reminder:nope:2026-01-01", runId: "r" })).status).toBe(400);
    const big = enc.encode(JSON.stringify({ message: "€".repeat(6000) })); // 18 KB of UTF-8
    expect((await signedFetch(t, "POST", "/n8n/workflow-errors", undefined, { rawBytes: big })).status).toBe(413);
  });
});

describe("overdue reminders (workflow 2)", () => {
  test("returns only the fields a reminder needs", async () => {
    const { t, key } = await overdueWorld();
    const data = await (await signedFetch(t, "GET", "/n8n/overdue-loans")).json();
    expect(data.isDone).toBe(true);
    expect(data.loans).toEqual([
      { reminderKey: key, toolName: "Cordless drill", dueDate: day(-1), daysOverdue: 1, borrower: { firstName: "Bo", email: "bo.borrower@example.com" } },
    ]);
  });

  test("pages by cursor, carrying the first page's day; a day change mid-walk asks for a restart", async () => {
    const { t } = await overdueWorld(150);
    const first = await (await signedFetch(t, "GET", "/n8n/overdue-loans")).json();
    expect(first.loans).toHaveLength(100);
    expect(first.isDone).toBe(false);
    const next = `/n8n/overdue-loans?asOf=${first.asOf}&cursor=${encodeURIComponent(first.cursor)}`;
    const second = await (await signedFetch(t, "GET", next)).json();
    expect(second.loans).toHaveLength(50);
    expect(second.isDone).toBe(true);

    const stale = `/n8n/overdue-loans?asOf=${day(-1)}&cursor=${encodeURIComponent(first.cursor)}`;
    expect((await signedFetch(t, "GET", stale)).status).toBe(409);
  });

  test("claim, deliver through the mailbox, and never twice", async () => {
    const { t, bo, loanId, key } = await overdueWorld();
    const first = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-1" });
    expect(first).toMatchObject({ claimed: true });
    expect(await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-1" })).toEqual(first);
    expect(await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-2" })).toEqual({ claimed: false, reason: "in_progress" });

    const msg = { key, claimToken: first.claimToken, subject: "s", text: "t" };
    expect(await post(t, "/n8n/deliveries", msg)).toEqual({ delivered: true, reason: null });
    // n8n crashed and retried after delivering: no second message.
    expect(await post(t, "/n8n/deliveries", msg)).toEqual({ delivered: false, reason: "already_sent" });
    expect(await t.run((ctx) => ctx.db.query("messages").collect())).toHaveLength(1);

    expect(await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-3" })).toEqual({ claimed: false, reason: "already_sent" });
    expect((await (await signedFetch(t, "GET", "/n8n/overdue-loans")).json()).loans).toHaveLength(0);
    const [mine] = await bo.as.query(api.loans.myRequests, {});
    expect(mine._id).toBe(loanId);
    expect(mine.activity).toMatchObject([{ kind: "overdue_reminder", status: "sent", channel: "mock" }]);
  });

  test("an expired lease is never handed back, not even to the same run", async () => {
    const { t, key } = await overdueWorld();
    const a = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-a" });
    vi.advanceTimersByTime(LEASE_MS + 60_000);
    const again = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-a" });
    expect(again.claimed).toBe(true);
    expect(again.claimToken).not.toBe(a.claimToken);
    // The old token can't deliver anymore.
    const msg = { key, subject: "s", text: "t" };
    expect(await post(t, "/n8n/deliveries", { ...msg, claimToken: a.claimToken })).toEqual({ delivered: false, reason: "lease_lost" });
    expect(await post(t, "/n8n/deliveries", { ...msg, claimToken: again.claimToken })).toEqual({ delivered: true, reason: null });
  });

  test("results: only issued tokens; a stale failure is ignored; a repeated failure changes nothing", async () => {
    const { t, key } = await overdueWorld();
    const a = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-a" });
    expect((await signedFetch(t, "POST", "/n8n/reminders/result", { reminderKey: key, claimToken: "forged#9", status: "sent" })).status).toBe(400);

    vi.advanceTimersByTime(LEASE_MS + 60_000);
    const b = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-b" });
    expect(await post(t, "/n8n/reminders/result", { reminderKey: key, claimToken: a.claimToken, status: "failed", error: "x" })).toEqual({
      duplicate: false,
      ignored: "stale_claim",
    });
    expect(await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-c" })).toEqual({ claimed: false, reason: "in_progress" });

    const fail = { reminderKey: key, claimToken: b.claimToken, status: "failed", error: "SMTP down" };
    expect(await post(t, "/n8n/reminders/result", fail)).toEqual({ duplicate: false, ignored: null });
    const before = await t.run((ctx) => ctx.db.query("automationEvents").first());
    vi.advanceTimersByTime(5_000);
    expect(await post(t, "/n8n/reminders/result", fail)).toEqual({ duplicate: true, ignored: null });
    expect((await t.run((ctx) => ctx.db.query("automationEvents").first()))?.at).toBe(before?.at);
    // A failed reminder can be claimed again by a later run.
    expect((await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "run-d" })).claimed).toBe(true);
  });

  test("a reminder claimed before midnight is not delivered after it", async () => {
    const { t, key } = await overdueWorld();
    const [today, tomorrow] = [day(0), day(1)];
    vi.setSystemTime(new Date(`${today}T23:59:50Z`));
    const claim = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "late" });
    vi.setSystemTime(new Date(`${tomorrow}T00:00:30Z`)); // 40 seconds later: lease still live
    const res = await post(t, "/n8n/deliveries", { key, claimToken: claim.claimToken, subject: "s", text: "t" });
    expect(res).toEqual({ delivered: false, reason: "stale_date" });
    expect(await t.run((ctx) => ctx.db.query("messages").collect())).toHaveLength(0);
  });

  test("the mailbox uses the borrower's current address, resolved inside the delivery", async () => {
    const { t, bo, key } = await overdueWorld();
    const claim = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "r" });
    await t.run((ctx) => ctx.db.patch(bo.userId, { email: "bo.new@example.com" }));
    expect(await post(t, "/n8n/deliveries", { key, claimToken: claim.claimToken, subject: "s", text: "t" })).toEqual({ delivered: true, reason: null });
    expect((await t.run((ctx) => ctx.db.query("messages").first()))?.to).toBe("bo.new@example.com");
  });

  test("a loan returned between claim and delivery is skipped, not reported as a failure", async () => {
    const { t, ana, loanId, key } = await overdueWorld();
    const admin = await signIn(t, "Ada Admin", "admin");
    const claim = await post(t, "/n8n/reminders/claim", { reminderKey: key, runId: "r" });
    await ana.as.mutation(api.loans.markReturned, { loanId });
    expect(await post(t, "/n8n/deliveries", { key, claimToken: claim.claimToken, subject: "s", text: "t" })).toEqual({ delivered: false, reason: "not_overdue" });
    expect((await t.run((ctx) => ctx.db.query("automationEvents").first()))?.status).toBe("skipped");
    expect((await admin.as.query(api.admin.automationHealth, {})).failedReminders).toHaveLength(0);
    expect((await ana.as.query(api.loans.incoming, {}))[0].activity).toEqual([]);
  });

  test("a claim made before issued-token tracking can still report its result", async () => {
    const { t, loanId, key } = await overdueWorld();
    await t.run((ctx) =>
      ctx.db.insert("automationEvents", { idempotencyKey: key, kind: "overdue_reminder", status: "claimed", loanId, at: Date.now(), attempts: 1, claimedBy: "40", claimToken: "40#1" }),
    );
    expect(await post(t, "/n8n/reminders/result", { reminderKey: key, claimToken: "40#1", status: "sent" })).toEqual({ duplicate: false, ignored: null });
  });

  test("only today's key can be claimed, and returned loans are skipped", async () => {
    const { t, ana, loanId } = await overdueWorld();
    for (const d of [day(-1), day(1)]) {
      expect(await post(t, "/n8n/reminders/claim", { reminderKey: `reminder:${loanId}:${d}`, runId: "r" })).toEqual({ claimed: false, reason: "stale_date" });
    }
    await ana.as.mutation(api.loans.markReturned, { loanId });
    expect(await post(t, "/n8n/reminders/claim", { reminderKey: `reminder:${loanId}:${day(0)}`, runId: "r" })).toEqual({ claimed: false, reason: "not_overdue" });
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

  test("delivers a payload whose signature checks out with the literal wire format", async () => {
    const { t, bo, toolId } = await requestWorld();
    const calls: { headers: Headers; body: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      calls.push({ headers: new Headers(init.headers), body: String(init.body) });
      return ack();
    });
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(calls).toHaveLength(1);
    const { headers, body } = calls[0];
    const ts = headers.get("x-lendloop-timestamp");
    // Wire format spelled out here, independent of the app's helpers: `${ts}.${body}`.
    expect(headers.get("x-lendloop-signature")).toBe(`sha256=${await hmacSha256Hex(OUTBOUND, `${ts}.${body}`)}`);
    expect(JSON.parse(body)).toMatchObject({ type: "loan.requested", recipient: { role: "lender", firstName: "Ana", email: "ana.lender@example.com" } });
    expect((await t.run((ctx) => ctx.db.query("outbox").first()))?.status).toBe("sent");
  });

  test("a stray HTTP 200 without the workflow's acknowledgement is a failure", async () => {
    const { t, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => new Response("<html>setup page</html>", { status: 200 }));
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const row = await t.run((ctx) => ctx.db.query("outbox").first());
    expect(row).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(row?.lastError).toContain("acknowledgement");
  });

  test("accepts the documented skip acknowledgements", async () => {
    const { t, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => ack({ ok: true, skipped: "superseded" }));
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await t.run((ctx) => ctx.db.query("outbox").first()))?.status).toBe("sent");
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
    expect(health.failedDeliveries[0]).toMatchObject({ attempts: MAX_ATTEMPTS, lastError: "n8n responded HTTP 503" });
    vi.stubGlobal("fetch", async () => ack());
    await admin.as.mutation(api.admin.retryDelivery, { outboxId: health.failedDeliveries[0]._id as Id<"outbox"> });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await admin.as.query(api.admin.automationHealth, {})).failedDeliveries).toHaveLength(0);
  });

  test("a retry uses the recipient's current email", async () => {
    const { t, ana, bo, toolId } = await requestWorld();
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return bodies.length === 1 ? new Response("down", { status: 503 }) : ack();
    });
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    vi.advanceTimersByTime(1); // start the first (failing) attempt
    await t.finishInProgressScheduledFunctions();
    await t.run((ctx) => ctx.db.patch(ana.userId, { email: "ana.new@example.com" }));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(JSON.parse(bodies[0]).recipient.email).toBe("ana.lender@example.com");
    expect(JSON.parse(bodies[1]).recipient.email).toBe("ana.new@example.com");
  });

  test("only the attempt holding the lease can record a failure; a confirmed delivery always wins", async () => {
    const { t, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    const row = (await t.run((ctx) => ctx.db.query("outbox").first()))!;
    const a = await t.mutation(internal.notifications.beginAttempt, { outboxId: row._id });
    vi.advanceTimersByTime(ATTEMPT_LEASE_MS + 1_000);
    const b = await t.mutation(internal.notifications.beginAttempt, { outboxId: row._id });
    expect(b!.generation).toBe(a!.generation + 1);
    await t.mutation(internal.notifications.recordAttempt, { outboxId: row._id, generation: a!.generation, ok: false, error: "late" });
    expect((await t.run((ctx) => ctx.db.get(row._id)))?.lastError).toBeUndefined();
    await t.mutation(internal.notifications.recordAttempt, { outboxId: row._id, generation: a!.generation, ok: true });
    expect((await t.run((ctx) => ctx.db.get(row._id)))?.status).toBe("sent");
  });

  test("attempts that keep crashing still end up failed (crash budget)", async () => {
    const { t, bo, toolId } = await requestWorld();
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    const row = (await t.run((ctx) => ctx.db.query("outbox").first()))!;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      expect(await t.mutation(internal.notifications.beginAttempt, { outboxId: row._id })).not.toBeNull();
      vi.advanceTimersByTime(ATTEMPT_LEASE_MS + 1_000); // the action "dies" without reporting
    }
    expect(await t.mutation(internal.notifications.beginAttempt, { outboxId: row._id })).toBeNull();
    expect((await t.run((ctx) => ctx.db.get(row._id)))?.status).toBe("failed");
  });

  test("the sweeper delivers an orphaned row hidden behind 200 rows in backoff", async () => {
    const { t, bo, toolId } = await requestWorld();
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return ack();
    });
    const loanId = await t.run((ctx) =>
      ctx.db.insert("loans", { toolId, lenderId: bo.userId, borrowerId: bo.userId, startDate: day(1), endDate: day(2), status: "pending" }),
    );
    const row = (nextAttemptAt: number, attempts: number) =>
      t.run((ctx) =>
        ctx.db.insert("outbox", { eventId: crypto.randomUUID(), loanId, type: "loan.requested", recipientRole: "lender", status: "pending", attempts, nextAttemptAt }),
      );
    // Older rows waiting in backoff first: a "take the first 200 pending" sweep would only see these.
    for (let i = 0; i < 200; i++) await row(Date.now() + 3_600_000, 1);
    // Then the orphan: due now, and nothing was ever scheduled for it.
    const orphan = await row(Date.now() - 1, 0);

    expect(await t.mutation(internal.notifications.sweep, {})).toEqual({ requeued: 1 });
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    expect(calls).toBe(1);
    expect((await t.run((ctx) => ctx.db.get(orphan)))?.status).toBe("sent");
  });

  test("claim + mailbox delivery is idempotent per eventId and shows on the loan", async () => {
    const { t, ana, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => ack());
    await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    const row = (await t.run((ctx) => ctx.db.query("outbox").first()))!;
    const key = `notify:${row.eventId}`;

    const claim = await post(t, "/n8n/notifications/claim", { eventId: row.eventId, runId: "exec-1" });
    expect(claim).toMatchObject({ claimed: true });
    expect(await post(t, "/n8n/notifications/claim", { eventId: row.eventId, runId: "exec-2" })).toEqual({ claimed: false, reason: "in_progress" });
    const msg = { key, claimToken: claim.claimToken, subject: "s", text: "t" };
    expect(await post(t, "/n8n/deliveries", msg)).toEqual({ delivered: true, reason: null });
    expect(await post(t, "/n8n/deliveries", msg)).toEqual({ delivered: false, reason: "already_sent" });
    expect(await post(t, "/n8n/notifications/claim", { eventId: row.eventId, runId: "exec-3" })).toEqual({ claimed: false, reason: "already_sent" });
    expect((await signedFetch(t, "POST", "/n8n/notifications/claim", { eventId: crypto.randomUUID(), runId: "r" })).status).toBe(404);

    const [incoming] = await ana.as.query(api.loans.incoming, {});
    expect(incoming.activity).toMatchObject([{ kind: "request_notification", status: "sent" }]);
  });

  test("a 'new request' is not delivered once the borrower cancelled, even if claimed before", async () => {
    const { t, bo, toolId } = await requestWorld();
    vi.stubGlobal("fetch", async () => ack());
    const loanId = await bo.as.mutation(api.loans.request, { toolId, startDate: day(1), endDate: day(2) });
    const requested = (await t.run((ctx) => ctx.db.query("outbox").first()))!;
    const claim = await post(t, "/n8n/notifications/claim", { eventId: requested.eventId, runId: "slow" });
    await bo.as.mutation(api.loans.cancel, { loanId });
    const res = await post(t, "/n8n/deliveries", {
      key: `notify:${requested.eventId}`,
      claimToken: claim.claimToken,
      subject: "New request",
      text: "approve or decline",
    });
    expect(res).toEqual({ delivered: false, reason: "superseded" });
    expect(await post(t, "/n8n/notifications/claim", { eventId: requested.eventId, runId: "again" })).toEqual({ claimed: false, reason: "superseded" });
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
