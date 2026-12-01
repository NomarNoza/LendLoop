"use client";

import { PackageOpen } from "lucide-react";
import Link from "next/link";
import { ConfirmButton } from "@/components/confirm-button";
import { EmptyState, ListSkeleton, PageHeader } from "@/components/states";
import { AvailabilityBadge } from "@/components/status-badges";
import { ToolFormDialog } from "@/components/tools/tool-form-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/convex/_generated/api";
import { useConvexAction } from "@/hooks/use-convex-action";
import { useStableQuery } from "@/hooks/use-stable-query";
import { useRefreshTick } from "@/hooks/use-refresh-tick";
import { categoryLabel, conditionLabel, formatRange } from "@/lib/format";

export function MyListingsView() {
  const refresh = useRefreshTick();
  const tools = useStableQuery(api.tools.myListings, refresh ? { refresh } : "skip");
  const remove = useConvexAction(api.tools.remove);

  return (
    <>
      <PageHeader title="My listings" description="What you're lending to the neighborhood." action={<ToolFormDialog />} />
      {tools === undefined ? (
        <ListSkeleton />
      ) : tools.length === 0 ? (
        <EmptyState icon={PackageOpen} title="You haven't listed anything yet">
          That ladder in the garage could save a neighbor a trip to the store.
        </EmptyState>
      ) : (
        <ul className="space-y-3">
          {tools.map((tool) => (
            <li key={tool._id} className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="min-w-0 font-medium [overflow-wrap:anywhere]">{tool.name}</h2>
                  <AvailabilityBadge
                    status={tool.availability.status}
                    dueBack={tool.availability.dueBack}
                    overdue={tool.availability.overdue}
                  />
                </div>
                <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  <Badge variant="secondary">{categoryLabel(tool.category)}</Badge>
                  {conditionLabel(tool.condition)}
                  {tool.pendingRequests > 0 && (
                    <Link href="/me/incoming" className="font-medium text-primary underline-offset-4 hover:underline">
                      {tool.pendingRequests} pending {tool.pendingRequests === 1 ? "request" : "requests"}
                    </Link>
                  )}
                </p>
                {tool.availability.upcoming.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Booked {tool.availability.upcoming.map((b) => formatRange(b.startDate, b.endDate)).join(", ")}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 gap-2">
                <ToolFormDialog tool={tool} trigger={<Button variant="outline" size="sm">Edit</Button>} />
                <ConfirmButton
                  label="Delete"
                  variant="ghost"
                  title={`Delete "${tool.name}"?`}
                  description={
                    tool.pendingRequests > 0
                      ? `Its ${tool.pendingRequests} pending ${tool.pendingRequests === 1 ? "request is" : "requests are"} cancelled and the borrowers are notified.`
                      : "Neighbors won't see it anymore. Past loans stay in everyone's history."
                  }
                  confirmLabel="Delete listing"
                  pending={remove.pending}
                  onConfirm={() => remove.execute({ toolId: tool._id }, "Listing deleted")}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
