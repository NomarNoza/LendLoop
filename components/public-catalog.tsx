"use client";

import { useQuery } from "convex/react";
import { Wrench } from "lucide-react";
import { EmptyState } from "@/components/states";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/convex/_generated/api";
import { categoryLabel } from "@/lib/format";

/** Read-only, name + category only. The query itself returns nothing else. */
export function PublicCatalog() {
  const tools = useQuery(api.tools.publicCatalog);

  if (tools === undefined) {
    return (
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true" aria-label="Loading tools">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-16 rounded-xl" />
        ))}
      </div>
    );
  }
  if (tools.length === 0) {
    return (
      <EmptyState icon={Wrench} title="Nothing listed yet">
        Be the first neighbor to lend something.
      </EmptyState>
    );
  }
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {tools.map((tool, i) => (
        <li key={`${tool.name}-${i}`} className="flex items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3.5">
          <span className="truncate font-medium">{tool.name}</span>
          <Badge variant="secondary" className="shrink-0">
            {categoryLabel(tool.category)}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
