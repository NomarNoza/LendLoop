import { ConvexError } from "convex/values";

/**
 * Every error a user can trigger is a ConvexError with a stable `code`, so the
 * UI can show `message` and tests can assert on `code`. Unexpected errors stay
 * plain Errors and are redacted by Convex in production.
 */
export type AppErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "INVALID_INPUT"
  | "CONFLICT";

export type AppErrorData = { code: AppErrorCode; message: string };

export function appError(code: AppErrorCode, message: string) {
  return new ConvexError<AppErrorData>({ code, message });
}
