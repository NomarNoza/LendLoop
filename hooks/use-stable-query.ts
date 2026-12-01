"use client";

import { useQuery, type OptionalRestArgsOrSkip } from "convex/react";
import type { FunctionReference, FunctionReturnType } from "convex/server";
import { useState } from "react";

/**
 * `useQuery` that keeps showing the previous result while new arguments load
 * (e.g. the UTC-midnight refresh, or switching a filter). Without it the view
 * would flash a skeleton and unmount any dialog or draft open inside a card.
 */
export function useStableQuery<Q extends FunctionReference<"query">>(
  query: Q,
  ...args: OptionalRestArgsOrSkip<Q>
): FunctionReturnType<Q> | undefined {
  const result = useQuery(query, ...args);
  const [previous, setPrevious] = useState(result);
  // Storing information from previous renders, as React documents it.
  if (result !== undefined && result !== previous) setPrevious(result);
  return result ?? previous;
}
