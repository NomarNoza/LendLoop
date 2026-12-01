/**
 * HTTP endpoints for n8n. Every route requires an HMAC signature made with
 * CONVEX_INBOUND_SECRET (see lib/hmac.ts). Handlers only call internal
 * functions, which are not reachable from the browser.
 */
import { httpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { toIsoDate } from "./lib/domain";
import type { AppErrorData } from "./lib/errors";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, inboundStringToSign, verifySignature } from "./lib/hmac";

const MAX_BODY_BYTES = 16 * 1024;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

const STATUS_BY_CODE: Record<AppErrorData["code"], number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INVALID_INPUT: 400,
  CONFLICT: 409,
};

type Body = Record<string, unknown>;

function str(body: Body, field: string, required = true): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) {
    if (required) throw new BadRequest(`"${field}" is required`);
    return undefined;
  }
  if (typeof value !== "string" || value.length > 1000) throw new BadRequest(`"${field}" must be a string`);
  return value;
}

function oneOf<T extends string>(body: Body, field: string, allowed: readonly T[]): T {
  const value = str(body, field) as T;
  if (!allowed.includes(value)) throw new BadRequest(`"${field}" must be one of ${allowed.join(", ")}`);
  return value;
}

class BadRequest extends Error {}

/** Wraps a handler with size limit, signature check, JSON parsing and error mapping. */
function signed(handler: (ctx: ActionCtx, body: Body) => Promise<unknown>) {
  return httpAction(async (ctx, request) => {
    const secret = process.env.CONVEX_INBOUND_SECRET;
    if (!secret) {
      console.error("[http] CONVEX_INBOUND_SECRET is not set; rejecting n8n request");
      return json(503, { error: "integration not configured" });
    }

    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) return json(413, { error: "payload too large" });
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json(413, { error: "payload too large" });

    const { pathname } = new URL(request.url);
    const verdict = await verifySignature({
      secret,
      timestamp: request.headers.get(TIMESTAMP_HEADER),
      signature: request.headers.get(SIGNATURE_HEADER),
      stringToSign: (ts) => inboundStringToSign(ts, request.method, pathname, raw),
      nowMs: Date.now(),
    });
    if (!verdict.ok) {
      // The reason is logged for operators but not returned to the caller.
      console.warn(`[http] rejected ${request.method} ${pathname}: ${verdict.reason}`);
      return json(401, { error: "invalid signature" });
    }

    let body: Body = {};
    if (raw.length > 0) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
        body = parsed as Body;
      } catch {
        return json(400, { error: "body must be a JSON object" });
      }
    }

    try {
      return json(200, await handler(ctx, body));
    } catch (e) {
      if (e instanceof BadRequest) return json(400, { error: e.message });
      if (e instanceof ConvexError) {
        const data = e.data as AppErrorData;
        return json(STATUS_BY_CODE[data.code] ?? 400, { error: data.message });
      }
      console.error(`[http] ${request.method} ${pathname} failed`, e);
      return json(500, { error: "internal error" });
    }
  });
}

const http = httpRouter();

http.route({
  path: "/n8n/overdue-loans",
  method: "GET",
  handler: signed(async (ctx) => {
    const asOf = toIsoDate(Date.now());
    const loans = await ctx.runQuery(internal.automation.overdueLoans, { asOf });
    return { asOf, count: loans.length, loans };
  }),
});

http.route({
  path: "/n8n/reminders/claim",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.claimReminder, { reminderKey: str(body, "reminderKey")! }),
  ),
});

http.route({
  path: "/n8n/reminders/result",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.recordReminderResult, {
      reminderKey: str(body, "reminderKey")!,
      status: oneOf(body, "status", ["sent", "failed"] as const),
      channel: str(body, "channel", false),
      error: str(body, "error", false),
    }),
  ),
});

http.route({
  path: "/n8n/notifications/claim",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.claimNotification, { eventId: str(body, "eventId")! }),
  ),
});

http.route({
  path: "/n8n/notifications/result",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.recordNotificationResult, {
      eventId: str(body, "eventId")!,
      status: oneOf(body, "status", ["sent", "failed"] as const),
      channel: str(body, "channel", false),
      error: str(body, "error", false),
    }),
  ),
});

http.route({
  path: "/n8n/workflow-errors",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.recordWorkflowError, {
      executionId: str(body, "executionId")!,
      workflow: str(body, "workflow")!,
      node: str(body, "node", false),
      message: str(body, "message")!,
    }),
  ),
});

export default http;
