"use client";

import { TriangleAlert } from "lucide-react";
import { EmptyState } from "@/components/states";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/format";

export default function ErrorBoundary({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-16">
      <EmptyState icon={TriangleAlert} title="This page hit a snag">
        <p className="mb-4">{errorMessage(error)}</p>
        <Button onClick={reset}>Try again</Button>
      </EmptyState>
    </main>
  );
}
