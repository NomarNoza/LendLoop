"use client";

import type { FunctionReturnType } from "convex/server";
import { Inbox } from "lucide-react";
import { ConfirmButton } from "@/components/confirm-button";
import { LoanCard } from "@/components/loans/loan-card";
import { EmptyState, ListSkeleton, PageHeader } from "@/components/states";
import { Button } from "@/components/ui/button";
import { api } from "@/convex/_generated/api";
import { useConvexAction } from "@/hooks/use-convex-action";
import { useStableQuery } from "@/hooks/use-stable-query";
import { useRefreshTick } from "@/hooks/use-refresh-tick";

type Loan = FunctionReturnType<typeof api.loans.incoming>[number];

export function IncomingView() {
  const refresh = useRefreshTick();
  const loans = useStableQuery(api.loans.incoming, refresh ? { refresh } : "skip");

  if (loans === undefined) {
    return (
      <>
        <PageHeader title="Incoming requests" />
        <ListSkeleton />
      </>
    );
  }

  const pending = loans.filter((l) => l.status === "pending");
  const active = loans
    .filter((l) => l.status === "approved")
    .sort((a, b) => Number(b.overdue) - Number(a.overdue) || a.startDate.localeCompare(b.startDate));
  const history = loans.filter((l) => !["pending", "approved"].includes(l.status));

  return (
    <>
      <PageHeader title="Incoming requests" description="Requests to borrow your tools. You decide who borrows what, and when." />
      {loans.length === 0 ? (
        <EmptyState icon={Inbox} title="No requests yet">
          When a neighbor asks to borrow one of your tools, it shows up here.
        </EmptyState>
      ) : (
        <div className="space-y-10">
          <Section title="Waiting for you" empty="You're all caught up." loans={pending} />
          <Section title="Lent out and upcoming" empty="Nothing out on loan." loans={active} />
          {history.length > 0 && <Section title="History" loans={history} />}
        </div>
      )}
    </>
  );
}

function Section({ title, loans, empty }: { title: string; loans: Loan[]; empty?: string }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-sm font-medium text-muted-foreground">
        {title} <span className="tabular-nums">({loans.length})</span>
      </h2>
      {loans.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="space-y-3">
          {loans.map((loan) => (
            <IncomingLoan key={loan._id} loan={loan} />
          ))}
        </ul>
      )}
    </section>
  );
}

function IncomingLoan({ loan }: { loan: Loan }) {
  const approve = useConvexAction(api.loans.approve);
  const decline = useConvexAction(api.loans.decline);
  const markReturned = useConvexAction(api.loans.markReturned);
  const busy = approve.pending || decline.pending || markReturned.pending;

  let actions = null;
  if (loan.status === "pending") {
    actions = (
      <>
        <ConfirmButton
          label="Decline"
          title={`Decline ${loan.counterpart.firstName}'s request?`}
          description="They'll get a notification that the request was declined."
          confirmLabel="Decline"
          pending={busy}
          onConfirm={() => decline.execute({ loanId: loan._id }, "Request declined")}
        />
        <Button size="sm" disabled={busy} onClick={() => approve.execute({ loanId: loan._id }, "Request approved. Notification queued.")}>
          Approve
        </Button>
      </>
    );
  } else if (loan.status === "approved" && !loan.started) {
    actions = <span className="text-sm text-muted-foreground">Starts soon</span>;
  } else if (loan.status === "approved") {
    actions = (
      <ConfirmButton
        label="Mark returned"
        variant="default"
        title={`Got the ${loan.tool.name} back?`}
        description="This closes the loan and makes the tool available again."
        confirmLabel="Yes, it's back"
        pending={busy}
        onConfirm={() => markReturned.execute({ loanId: loan._id }, "Marked as returned")}
      />
    );
  }

  return (
    <LoanCard
      perspective="lender"
      toolName={loan.tool.name}
      toolRemoved={loan.tool.removed}
      whoLabel="for"
      who={loan.counterpart.firstName}
      startDate={loan.startDate}
      endDate={loan.endDate}
      status={loan.status}
      overdue={loan.overdue}
      daysOverdue={loan.daysOverdue}
      systemReason={loan.systemReason}
      activity={loan.activity}
      actions={actions}
    />
  );
}
