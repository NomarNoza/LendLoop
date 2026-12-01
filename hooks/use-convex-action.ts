"use client";

import { useMutation } from "convex/react";
import type { FunctionArgs, FunctionReference } from "convex/server";
import { useState } from "react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/format";

/**
 * Runs a Convex mutation with a pending flag and toasts for success/failure.
 * Business rules live in Convex; this only reports what the server decided.
 */
export function useConvexAction<M extends FunctionReference<"mutation">>(mutation: M) {
  const run = useMutation(mutation);
  const [pending, setPending] = useState(false);

  async function execute(args: FunctionArgs<M>, success?: string): Promise<boolean> {
    setPending(true);
    try {
      await run(args);
      if (success) toast.success(success);
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    } finally {
      setPending(false);
    }
  }

  return { execute, pending };
}
