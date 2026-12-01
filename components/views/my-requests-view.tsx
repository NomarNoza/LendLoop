"use client";

import { Inbox } from "lucide-react";
import Link from "next/link";
import { ConfirmButton } from "@/components/confirm-button";
import { LoanCard } from "@/components/loans/loan-card";
import { EmptyState, ListSkeleton, PageHeader } from "@/components/states";
import { buttonVariants } from "@/components/ui/button";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { useConvexAction } from "@/hooks/use-convex-action";
import { useStableQuery } from "@/hooks/use-stable-query";
import { useRefreshTick } from "@/hooks/use-refresh-tick";

export function MyRequestsView() {
  const refresh = useRefreshTick();
  const loans = useStableQuery(api.loans.myRequests, refresh ? { refresh } : "skip");
  const cancel = useConvexAction(api.loans.cancel);

  return (
    <>
      <PageHeader title="My requests" description="Things you asked to borrow, and where each request stands." />
      {loans === undefined ? (
        <ListSkeleton />
      ) : loans.length === 0 ? (
        <EmptyState icon={Inbox} title="No requests yet">
          <p className="mb-4">Find something you need and pick your dates.</p>
          <Link href="/tools" className={buttonVariants()}>
            Browse tools
          </Link>
        </EmptyState>
      ) : (
        <ul className="space-y-3">
          {loans.map((loan) => (
            <LoanCard
              key={loan._id}
              perspective="borrower"
              toolName={loan.tool.name}
              toolRemoved={loan.tool.removed}
              whoLabel="from"
              who={loan.counterpart.firstName}
              trusted={loan.counterpart.trustedLender}
              startDate={loan.startDate}
              endDate={loan.endDate}
              status={loan.status}
              overdue={loan.overdue}
              daysOverdue={loan.daysOverdue}
              systemReason={loan.systemReason}
              activity={loan.activity}
              actions={
                loan.status === "pending" || (loan.status === "approved" && !loan.started) ? (
                  <ConfirmButton
                    label={loan.status === "approved" ? "Cancel loan" : "Cancel request"}
                    title={loan.status === "approved" ? "Cancel this loan?" : "Cancel this request?"}
                    description={`${loan.counterpart.firstName} will be told you no longer need the ${loan.tool.name}.`}
                    confirmLabel={loan.status === "approved" ? "Cancel loan" : "Cancel request"}
                    pending={cancel.pending}
                    onConfirm={() => cancel.execute({ loanId: loan._id as Id<"loans"> }, "Request cancelled")}
                  />
                ) : undefined
              }
            />
          ))}
        </ul>
      )}
    </>
  );
}
