"use client";

import { Bell, BellRing, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { LoanStatusBadge, TrustedBadge } from "@/components/status-badges";
import type { AutomationKind, AutomationStatus, LoanStatus } from "@/convex/lib/domain";
import { formatRange, timeAgo } from "@/lib/format";

export type Activity = { kind: AutomationKind; status: AutomationStatus; at: number; channel: string | null };

const SYSTEM_REASONS: Record<string, string> = {
  dates_taken: "Another request for these dates was approved.",
  removed_by_owner: "The owner removed this listing.",
  removed_by_admin: "An admin removed this listing.",
};

function describe(a: Activity, perspective: "borrower" | "lender" | "admin") {
  const failed = a.status === "failed";
  if (a.kind === "overdue_reminder") {
    return failed ? "Reminder failed to send" : perspective === "borrower" ? "Reminder sent to you" : "Reminder sent";
  }
  if (a.kind === "request_notification") {
    return failed ? "Notification failed" : "Notification sent";
  }
  return "Automation error";
}

/** Bonus: recent automation activity on each loan, e.g. "Reminder sent 2 days ago". */
export function ActivityLine({ activity, perspective }: { activity: Activity[]; perspective: "borrower" | "lender" | "admin" }) {
  if (activity.length === 0) return null;
  const [latest, ...rest] = activity;
  const Icon = latest.status === "failed" ? TriangleAlert : latest.kind === "overdue_reminder" ? BellRing : Bell;
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted-foreground" title={activity.map((a) => `${describe(a, perspective)} · ${new Date(a.at).toLocaleString()}`).join("\n")}>
      <Icon className={latest.status === "failed" ? "size-3.5 text-destructive" : "size-3.5"} aria-hidden />
      {describe(latest, perspective)} {timeAgo(latest.at)}
      {rest.length > 0 && <span>· {rest.length} earlier</span>}
    </p>
  );
}

export function LoanCard({
  toolName,
  toolRemoved,
  who,
  whoLabel,
  trusted,
  startDate,
  endDate,
  status,
  overdue,
  daysOverdue,
  systemReason,
  activity,
  perspective,
  actions,
}: {
  toolName: string;
  toolRemoved?: boolean;
  who: string;
  whoLabel: string;
  trusted?: boolean;
  startDate: string;
  endDate: string;
  status: LoanStatus;
  overdue: boolean;
  daysOverdue: number;
  systemReason?: string | null;
  activity: Activity[];
  perspective: "borrower" | "lender" | "admin";
  actions?: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 font-medium [overflow-wrap:anywhere]">{toolName}</h3>
          {toolRemoved && <span className="text-xs text-muted-foreground">(listing removed)</span>}
          <LoanStatusBadge status={status} overdue={overdue} />
        </div>
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
          <span>{formatRange(startDate, endDate)}</span>
          <span aria-hidden>·</span>
          <span>
            {whoLabel} {who}
          </span>
          {trusted && <TrustedBadge />}
        </p>
        {overdue && (
          <p className="text-sm text-red-700">
            {daysOverdue === 1 ? "1 day" : `${daysOverdue} days`} past the return date
          </p>
        )}
        {systemReason && SYSTEM_REASONS[systemReason] && (
          <p className="text-sm text-muted-foreground">{SYSTEM_REASONS[systemReason]}</p>
        )}
        <ActivityLine activity={activity} perspective={perspective} />
      </div>
      {actions && <div className="flex shrink-0 gap-2">{actions}</div>}
    </li>
  );
}
