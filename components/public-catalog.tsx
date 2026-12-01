"use client";

import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/convex/_generated/api";
import { useStableQuery } from "@/hooks/use-stable-query";
import { useRefreshTick } from "@/hooks/use-refresh-tick";
import { categoryLabel } from "@/lib/format";

const SHOWN = 7;

/**
 * The landing's "notice board": tools available today, name and category only.
 * The query itself returns nothing else, so there's nothing to hide here.
 */
export function PublicCatalog() {
  const refresh = useRefreshTick();
  const tools = useStableQuery(api.tools.publicCatalog, refresh ? { refresh } : "skip");

  return (
    <section aria-labelledby="available-heading" className="rounded-2xl border bg-card shadow-[0_1px_0_oklch(0.2_0.02_160/0.04),0_12px_32px_-16px_oklch(0.2_0.02_160/0.18)]">
      <header className="flex items-baseline justify-between gap-3 border-b px-5 py-4">
        <h2 id="available-heading" className="font-semibold tracking-tight">
          Available right now
        </h2>
        {tools && tools.length > 0 && (
          <span className="text-sm text-muted-foreground tabular-nums">
            {tools.length} {tools.length === 1 ? "tool" : "tools"}
          </span>
        )}
      </header>

      {tools === undefined ? (
        <ul aria-busy="true" aria-label="Loading tools" className="divide-y">
          {Array.from({ length: 5 }, (_, i) => (
            <li key={i} className="flex items-center justify-between px-5 py-3.5">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-16" />
            </li>
          ))}
        </ul>
      ) : tools.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">
          Nothing on the board yet. Be the first neighbor to lend something.
        </p>
      ) : (
        <>
          <ul className="divide-y">
            {tools.slice(0, SHOWN).map((tool, i) => (
              <li key={`${tool.name}-${i}`} className="flex items-center justify-between gap-4 px-5 py-3">
                <span className="truncate">{tool.name}</span>
                <span className="shrink-0 text-sm text-muted-foreground">{categoryLabel(tool.category)}</span>
              </li>
            ))}
          </ul>
          {tools.length > SHOWN && (
            <p className="border-t px-5 py-3 text-sm text-muted-foreground">
              and {tools.length - SHOWN} more on the board
            </p>
          )}
        </>
      )}
    </section>
  );
}
