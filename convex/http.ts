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
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature, withBody } from "./lib/hmac";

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
class BadRequest extends Error {}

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

/**
 * Reads the body as bytes and stops at the cap, whether or not the client
 * sent a Content-Length. Returns null when the body is too large.
 */
async function readBodyCapped(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Wraps a handler with size limit, signature check, JSON parsing and error mapping. */
function signed(handler: (ctx: ActionCtx, body: Body, url: URL) => Promise<unknown>) {
  return httpAction(async (ctx, request) => {
    const secret = process.env.CONVEX_INBOUND_SECRET;
    if (!secret) {
      console.error("[http] CONVEX_INBOUND_SECRET is not set; rejecting n8n request");
      return json(503, { error: "integration not configured" });
    }

    const raw = await readBodyCapped(request, MAX_BODY_BYTES);
    if (raw === null) return json(413, { error: "payload too large" });

    const url = new URL(request.url);
    // Signed message = `${ts}.${METHOD}.${path+query}.` followed by the exact body bytes.
    const verdict = await verifySignature({
      secret,
      timestamp: request.headers.get(TIMESTAMP_HEADER),
      signature: request.headers.get(SIGNATURE_HEADER),
      stringToSign: (ts) => withBody(`${ts}.${request.method.toUpperCase()}.${url.pathname}${url.search}.`, raw),
      nowMs: Date.now(),
    });
    if (!verdict.ok) {
      // The reason is logged for operators but not returned to the caller.
      console.warn(`[http] rejected ${request.method} ${url.pathname}: ${verdict.reason}`);
      return json(401, { error: "invalid signature" });
    }

    let body: Body = {};
    if (raw.length > 0) {
      try {
        // Decoded only after the signature over the raw bytes checked out.
        const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
        body = parsed as Body;
      } catch {
        return json(400, { error: "body must be a JSON object" });
      }
    }

    try {
      return json(200, await handler(ctx, body, url));
    } catch (e) {
      if (e instanceof BadRequest) return json(400, { error: e.message });
      if (e instanceof DayChanged) return json(409, { error: "the UTC day changed; restart from the first page", restart: true });
      if (e instanceof ConvexError) {
        const data = e.data as AppErrorData;
        return json(STATUS_BY_CODE[data.code] ?? 400, { error: data.message });
      }
      console.error(`[http] ${request.method} ${url.pathname} failed`, e);
      return json(500, { error: "internal error" });
    }
  });
}

const RESULT = ["sent", "failed"] as const;
const http = httpRouter();

class DayChanged extends Error {}

/**
 * One page of overdue loans. Follow `cursor` (passing back the `asOf` of the
 * first page) until `isDone`. A cursor belongs to one day's query: if the UTC
 * day changes mid-walk the endpoint answers 409 and the caller restarts.
 */
http.route({
  path: "/n8n/overdue-loans",
  method: "GET",
  handler: signed(async (ctx, _body, url) => {
    const asOf = toIsoDate(Date.now());
    const cursor = url.searchParams.get("cursor");
    const requestedDay = url.searchParams.get("asOf");
    if (cursor && requestedDay !== asOf) throw new DayChanged();
    if (cursor !== null && cursor.length > 2000) throw new BadRequest('"cursor" is too long');
    const page = await ctx.runQuery(internal.automation.overdueLoans, {
      asOf,
      paginationOpts: { cursor: cursor || null, numItems: 100 },
    });
    return { asOf, count: page.loans.length, ...page };
  }),
});

http.route({
  path: "/n8n/reminders/claim",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.claimReminder, {
      reminderKey: str(body, "reminderKey")!,
      runId: str(body, "runId")!,
    }),
  ),
});

http.route({
  path: "/n8n/reminders/result",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.recordReminderResult, {
      reminderKey: str(body, "reminderKey")!,
      claimToken: str(body, "claimToken")!,
      status: oneOf(body, "status", RESULT),
      channel: str(body, "channel", false),
      error: str(body, "error", false),
    }),
  ),
});

http.route({
  path: "/n8n/notifications/claim",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.claimNotification, {
      eventId: str(body, "eventId")!,
      runId: str(body, "runId")!,
    }),
  ),
});

http.route({
  path: "/n8n/notifications/result",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.recordNotificationResult, {
      eventId: str(body, "eventId")!,
      claimToken: str(body, "claimToken")!,
      status: oneOf(body, "status", RESULT),
      channel: str(body, "channel", false),
      error: str(body, "error", false),
    }),
  ),
});

/** The mock channel: deliver and record in one transaction (see automation.deliverMock). */
http.route({
  path: "/n8n/deliveries",
  method: "POST",
  handler: signed(async (ctx, body) =>
    ctx.runMutation(internal.automation.deliverMock, {
      key: str(body, "key")!,
      claimToken: str(body, "claimToken")!,
      to: str(body, "to")!,
      subject: str(body, "subject")!,
      text: str(body, "text")!,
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
