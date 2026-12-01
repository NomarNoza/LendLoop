"use client";

import type { FunctionReturnType } from "convex/server";
import { SearchX, Trash2 } from "lucide-react";
import { useState } from "react";
import { ConfirmButton } from "@/components/confirm-button";
import { EmptyState, ListSkeleton, PageHeader } from "@/components/states";
import { AvailabilityBadge, TrustedBadge } from "@/components/status-badges";
import { RequestDialog } from "@/components/tools/request-dialog";
import { ToolFormDialog } from "@/components/tools/tool-form-dialog";
import { Badge } from "@/components/ui/badge";
import { api } from "@/convex/_generated/api";
import { CATEGORIES, type Category } from "@/convex/lib/domain";
import { useConvexAction } from "@/hooks/use-convex-action";
import { useStableQuery } from "@/hooks/use-stable-query";
import { useRefreshTick } from "@/hooks/use-refresh-tick";
import { useViewer } from "@/hooks/use-viewer";
import { categoryLabel, conditionLabel, formatRange } from "@/lib/format";
import { cn } from "@/lib/utils";

type Tool = FunctionReturnType<typeof api.tools.list>[number];

export function BrowseView() {
  const [category, setCategory] = useState<Category | undefined>(undefined);
  const refresh = useRefreshTick();
  const tools = useStableQuery(api.tools.list, refresh ? { category, refresh } : "skip");

  return (
    <>
      <PageHeader
        title="Browse tools"
        description="Everything your neighbors are lending. Request dates and the owner decides."
        action={<ToolFormDialog />}
      />

      <div role="group" aria-label="Filter by category" className="mb-6 flex flex-wrap gap-2">
        <FilterChip active={category === undefined} onClick={() => setCategory(undefined)}>
          All
        </FilterChip>
        {CATEGORIES.map((c) => (
          <FilterChip key={c} active={category === c} onClick={() => setCategory(c)}>
            {categoryLabel(c)}
          </FilterChip>
        ))}
      </div>

      {tools === undefined ? (
        <ListSkeleton rows={4} />
      ) : tools.length === 0 ? (
        <EmptyState icon={SearchX} title={category ? `No ${categoryLabel(category).toLowerCase()} yet` : "No tools listed yet"}>
          {category ? "Try another category, or list one yourself." : "List the first one and get the loop going."}
        </EmptyState>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {tools.map((tool) => (
            <ToolCard key={tool._id} tool={tool} />
          ))}
        </ul>
      )}
    </>
  );
}

function FilterChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "rounded-full border px-3 py-1 text-sm transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring pointer-coarse:py-2",
        active ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

function ToolCard({ tool }: { tool: Tool }) {
  const viewer = useViewer();
  const remove = useConvexAction(api.admin.removeTool);

  return (
    <li className="flex flex-col rounded-xl border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <h2 className="min-w-0 font-medium leading-snug [overflow-wrap:anywhere]">{tool.name}</h2>
        <AvailabilityBadge
                    status={tool.availability.status}
                    dueBack={tool.availability.dueBack}
                    overdue={tool.availability.overdue}
                  />
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
        <Badge variant="secondary">{categoryLabel(tool.category)}</Badge>
        <span>{conditionLabel(tool.condition)}</span>
      </div>
      {tool.description && <p className="mt-3 text-sm text-pretty text-muted-foreground [overflow-wrap:anywhere]">{tool.description}</p>}
      {tool.availability.upcoming.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Booked {tool.availability.upcoming.map((b) => formatRange(b.startDate, b.endDate)).join(", ")}
        </p>
      )}

      <div className="mt-auto flex items-center justify-between gap-2 pt-4">
        <div className="min-w-0 text-sm">
          {tool.isMine ? (
            <span className="text-muted-foreground">Your listing</span>
          ) : (
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="truncate">{tool.owner.firstName}</span>
              {tool.owner.trustedLender && <TrustedBadge />}
            </span>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          {viewer.role === "admin" && (
            <ConfirmButton
              label={
                <>
                  <Trash2 aria-hidden />
                  <span className="sr-only">Remove listing</span>
                </>
              }
              variant="ghost"
              size="icon-sm"
              title={`Remove "${tool.name}"?`}
              description="The listing disappears for everyone and pending requests are cancelled. Approved loans stay until returned."
              confirmLabel="Remove listing"
              pending={remove.pending}
              onConfirm={() => remove.execute({ toolId: tool._id }, "Listing removed")}
            />
          )}
          {!tool.isMine &&
            (tool.hasPendingRequest ? (
              <Badge variant="outline">Requested</Badge>
            ) : (
              <RequestDialog
                toolId={tool._id}
                toolName={tool.name}
                ownerName={tool.owner.firstName}
                booked={tool.availability.booked}
                description={tool.description}
              />
            ))}
        </div>
      </div>
    </li>
  );
}
