"use client";

import { useQuery } from "convex/react";
import { CircleCheck, RefreshCw, ShieldAlert, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { ActivityLine } from "@/components/loans/loan-card";
import { EmptyState, ListSkeleton, PageHeader } from "@/components/states";
import { LoanStatusBadge, TrustedBadge } from "@/components/status-badges";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/convex/_generated/api";
import { LIMITS, LOAN_STATUSES, type LoanStatus } from "@/convex/lib/domain";
import { useConvexAction } from "@/hooks/use-convex-action";
import { useViewer } from "@/hooks/use-viewer";
import { useUtcToday } from "@/hooks/use-utc-today";
import { formatRange, timeAgo } from "@/lib/format";


export function AdminView() {
  const viewer = useViewer();
  // UI convenience only: every admin query and mutation re-checks the role in Convex.
  if (viewer.role !== "admin") {
    return (
      <EmptyState icon={ShieldAlert} title="Admins only">
        This page is for neighborhood admins.
      </EmptyState>
    );
  }
  return (
    <>
      <PageHeader title="Admin" description="Moderate listings, watch every loan, and keep the automations healthy. Remove listings from Browse." />
      <div className="space-y-12">
        <AutomationHealth />
        <AllLoans />
        <Users />
      </div>
    </>
  );
}

function SectionTitle({ children }: { children: string }) {
  return <h2 className="mb-3 text-lg font-semibold tracking-tight">{children}</h2>;
}

function AutomationHealth() {
  const health = useQuery(api.admin.automationHealth);
  const retry = useConvexAction(api.admin.retryDelivery);

  if (health === undefined) return <ListSkeleton rows={1} />;
  const problems = health.failedDeliveries.length + health.workflowErrors.length + health.failedReminders.length;
  // Deliveries that already failed at least once and are waiting for their next backoff attempt.
  // The server returns only pending deliveries that already failed once or are past due.
  const retrying = health.pendingDeliveries;

  return (
    <section>
      <SectionTitle>Automation health</SectionTitle>
      {retrying.length > 0 && (
        <ul className="mb-2 space-y-2">
          {retrying.map((d) => (
            <li key={d._id} className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
              <RefreshCw className="mt-0.5 size-4 shrink-0 text-amber-700" aria-hidden />
              <span className="min-w-0">
                <strong>{d.type}</strong>{" "}
                {d.attempts === 0 ? "is waiting to be re-queued" : `is retrying: attempt ${d.attempts} of ${LIMITS.maxDeliveryAttempts} failed`}
                {d.nextAttemptAt ? `, next try ${timeAgo(d.nextAttemptAt)}` : ""}.
                {d.lastError && (
                  <span className="block truncate text-muted-foreground" title={d.lastError}>
                    {d.lastError}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {problems === 0 ? (
        retrying.length === 0 && (
          <p className="flex items-center gap-2 rounded-xl border bg-card px-4 py-3 text-sm">
            <CircleCheck className="size-4 text-emerald-600" aria-hidden />
            All automations healthy: no failed deliveries, reminders or workflow runs.
          </p>
        )
      ) : (
        <ul className="space-y-2">
          {health.failedDeliveries.map((d) => (
            <li key={d._id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm">
              <span className="flex items-center gap-2">
                <TriangleAlert className="size-4 text-red-700" aria-hidden />
                <span>
                  <strong>{d.type}</strong> could not reach n8n after {d.attempts} attempts ({timeAgo(d.createdAt)}).{" "}
                  <span className="text-muted-foreground">{d.lastError}</span>
                </span>
              </span>
              <Button size="sm" variant="outline" disabled={retry.pending} onClick={() => retry.execute({ outboxId: d._id }, "Queued for delivery")}>
                Retry
              </Button>
            </li>
          ))}
          {health.failedReminders.map((r) => (
            <li key={r._id} className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
              <TriangleAlert className="size-4 text-amber-700" aria-hidden />
              Overdue reminder failed {timeAgo(r.at)}. <span className="text-muted-foreground">{r.detail}</span>
            </li>
          ))}
          {health.workflowErrors.map((e) => (
            <li key={e._id} className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
              <TriangleAlert className="size-4 text-amber-700" aria-hidden />
              n8n run failed {timeAgo(e.at)}: <span className="text-muted-foreground">{e.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AllLoans() {
  const [status, setStatus] = useState<LoanStatus | "">("");
  const [overdueOnly, setOverdueOnly] = useState(false);
  const today = useUtcToday();
  const loans = useQuery(api.admin.allLoans, today ? { status: status || undefined, overdueOnly, today } : "skip");

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <SectionTitle>All loans</SectionTitle>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={overdueOnly} onChange={(e) => setOverdueOnly(e.target.checked)} className="size-4 accent-primary" />
            Overdue only
          </label>
          <NativeSelect aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value as LoanStatus | "")} className="w-36">
            <option value="">All statuses</option>
            {LOAN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s[0].toUpperCase() + s.slice(1)}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      {loans === undefined ? (
        <ListSkeleton rows={2} />
      ) : loans.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">No loans match.</p>
      ) : (
        <div className="rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Tool</TableHead>
                <TableHead>Lender</TableHead>
                <TableHead>Borrower</TableHead>
                <TableHead>Dates</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Automation</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loans.map((l) => (
                <TableRow key={l._id}>
                  <TableCell className="font-medium">
                    {l.toolName}
                    {l.toolRemoved && <span className="ml-1 text-xs text-muted-foreground">(removed)</span>}
                  </TableCell>
                  <TableCell>
                    <span className="flex flex-col">
                      {l.lender.name}
                      {l.lender.trustedLender && <TrustedBadge />}
                    </span>
                  </TableCell>
                  <TableCell>{l.borrower.name}</TableCell>
                  <TableCell className="whitespace-nowrap">{formatRange(l.startDate, l.endDate)}</TableCell>
                  <TableCell>
                    <LoanStatusBadge status={l.status} overdue={l.overdue} />
                  </TableCell>
                  <TableCell>
                    <ActivityLine activity={l.activity} perspective="admin" />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

function Users() {
  const users = useQuery(api.admin.listUsers);
  const setTrusted = useConvexAction(api.admin.setTrustedLender);

  return (
    <section>
      <SectionTitle>Neighbors</SectionTitle>
      {users === undefined ? (
        <ListSkeleton rows={2} />
      ) : (
        <div className="rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Listings</TableHead>
                <TableHead className="text-right">Trusted Lender</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {users.map((u) => (
                <TableRow key={u._id}>
                  <TableCell className="font-medium">
                    {u.name} {u.isMe && <span className="text-xs text-muted-foreground">(you)</span>}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{u.email ?? "Not set"}</TableCell>
                  <TableCell>{u.role === "admin" ? <Badge>Admin</Badge> : <span className="text-muted-foreground">User</span>}</TableCell>
                  <TableCell className="tabular-nums">{u.activeListings}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant={u.trustedLender ? "secondary" : "outline"}
                      aria-pressed={u.trustedLender}
                      disabled={setTrusted.pending}
                      onClick={() =>
                        setTrusted.execute(
                          { userId: u._id, trusted: !u.trustedLender },
                          u.trustedLender ? `${u.name} is no longer a Trusted Lender` : `${u.name} is now a Trusted Lender`,
                        )
                      }
                    >
                      {u.trustedLender ? "Trusted ✓" : "Mark trusted"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
