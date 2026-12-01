"use client";

import { useSyncExternalStore } from "react";
import { toIsoDate } from "@/convex/lib/domain";

function msUntilNextUtcMidnight(now: number) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - now + 1_000;
}

function subscribe(onChange: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(() => {
      onChange();
      schedule();
    }, msUntilNextUtcMidnight(Date.now()));
  };
  schedule();
  return () => clearTimeout(timer);
}

const getSnapshot = () => toIsoDate(Date.now());
// No clock during prerender: the static shell must not depend on the current time.
const getServerSnapshot = () => undefined;

/**
 * Today's UTC calendar date on the client (undefined while prerendering),
 * updated at UTC midnight. Passed to Convex queries as an argument so
 * availability and "overdue" re-compute when the day changes, even if no data
 * changed: Convex re-runs a query when its arguments or the data it read
 * change, not when the clock moves.
 */
export function useUtcToday(): string | undefined {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
