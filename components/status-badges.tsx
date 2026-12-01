import { BadgeCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { LoanStatus } from "@/convex/lib/domain";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";

const LOAN_STYLES: Record<LoanStatus, { label: string; className: string }> = {
  pending: { label: "Pending", className: "bg-amber-100 text-amber-900" },
  approved: { label: "Approved", className: "bg-emerald-100 text-emerald-900" },
  declined: { label: "Declined", className: "bg-muted text-muted-foreground" },
  cancelled: { label: "Cancelled", className: "bg-muted text-muted-foreground" },
  returned: { label: "Returned", className: "bg-sky-100 text-sky-900" },
};

export function LoanStatusBadge({ status, overdue }: { status: LoanStatus; overdue?: boolean }) {
  if (overdue) return <Badge className="bg-red-100 text-red-900">Overdue</Badge>;
  const s = LOAN_STYLES[status];
  return <Badge className={s.className}>{s.label}</Badge>;
}

export function AvailabilityBadge({
  status,
  dueBack,
  overdue,
}: {
  status: "available" | "on_loan";
  dueBack: string | null;
  overdue: boolean;
}) {
  return status === "available" ? (
    <Badge className="bg-emerald-100 text-emerald-900">Available</Badge>
  ) : (
    overdue && dueBack ? (
      <Badge className="bg-red-100 text-red-900">On loan · overdue since {formatDate(dueBack)}</Badge>
    ) : (
      <Badge className="bg-amber-100 text-amber-900">On loan{dueBack ? ` · due ${formatDate(dueBack)}` : ""}</Badge>
    )
  );
}

export function TrustedBadge({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs font-medium text-amber-700", className)}>
      <BadgeCheck className="size-3.5" aria-hidden />
      Trusted Lender
    </span>
  );
}
