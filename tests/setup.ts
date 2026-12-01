/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { toIsoDate } from "../convex/lib/domain";
import schema from "../convex/schema";

export const modules = import.meta.glob("../convex/**/*.ts");

export function setup() {
  return convexTest(schema, modules);
}

export type T = ReturnType<typeof setup>;

/** Signs a user in and creates their users row, like the app does after Clerk sign-in. */
export async function signIn(t: T, name: string, role: "user" | "admin" = "user") {
  const slug = name.toLowerCase().replace(/\s+/g, ".");
  const as = t.withIdentity({
    tokenIdentifier: `https://clerk.test|${slug}`,
    subject: slug,
    name,
    givenName: name.split(" ")[0],
    email: `${slug}@example.com`,
  });
  const userId = (await as.mutation(api.users.store, {})) as Id<"users">;
  if (role === "admin") await t.run((ctx) => ctx.db.patch(userId, { role: "admin" }));
  return { as, userId };
}

/**
 * Fake timers pinned to a fixed UTC midday, so tests that advance the clock
 * (leases, backoff) never cross midnight and flake.
 */
export const NOON = new Date("2026-06-15T12:00:00Z");
export function pinClock() {
  vi.useFakeTimers({ now: NOON });
}

export function day(offset: number) {
  return toIsoDate(Date.now() + offset * 86_400_000);
}

export const drill = {
  name: "Cordless drill",
  category: "power_tools" as const,
  condition: "good" as const,
  description: "18V with two batteries.",
};

/** Asserts a promise rejects with a ConvexError carrying `code`. */
export async function expectCode(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (e) {
    const data = (e as { data?: { code?: string } }).data;
    if (data?.code === code) return;
    throw new Error(`Expected ${code}, got ${data?.code ?? (e as Error).message}`);
  }
  throw new Error(`Expected ${code}, but the call succeeded`);
}
