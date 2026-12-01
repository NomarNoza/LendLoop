"use client";

import { useSyncExternalStore } from "react";

const TICK_MS = 5 * 60_000;

function subscribe(onChange: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(() => {
      onChange();
      schedule();
    }, TICK_MS - (Date.now() % TICK_MS) + 500);
  };
  schedule();
  return () => clearTimeout(timer);
}

/** Changes every 5 minutes, aligned to the clock: "2026-12-01T23:55". */
const getSnapshot = () => new Date(Date.now() - (Date.now() % TICK_MS)).toISOString().slice(0, 16);
// No clock during prerender: the static shell must not depend on the current time.
const getServerSnapshot = () => undefined;

/**
 * A refresh signal for Convex queries that depend on "today" (availability,
 * overdue). The server computes with its own clock and ignores this value;
 * passing it as an argument just makes the subscription re-run every few
 * minutes, so views roll over at UTC midnight within minutes, even when the
 * device clock is a little off. Undefined while prerendering.
 */
export function useRefreshTick(): string | undefined {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
