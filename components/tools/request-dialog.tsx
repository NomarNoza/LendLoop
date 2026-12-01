"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { LIMITS, addDays, daysBetween, rangesOverlap } from "@/convex/lib/domain";
import { useConvexAction } from "@/hooks/use-convex-action";
import { formatRange, todayIso } from "@/lib/format";

type Range = { startDate: string; endDate: string };
const DEFAULT_DAYS = 3;

/** First free window of up to DEFAULT_DAYS, starting today, that avoids every booked range. */
function firstFreeRange(booked: Range[], today: string): Range {
  let start = today;
  for (let guard = 0; guard < LIMITS.maxLeadDays; guard++) {
    const blocking = booked.find((b) => b.startDate <= start && start <= b.endDate);
    if (!blocking) break;
    start = addDays(blocking.endDate, 1);
  }
  let end = addDays(start, DEFAULT_DAYS - 1);
  const next = booked.filter((b) => b.startDate > start).sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
  if (next && next.startDate <= end) end = addDays(next.startDate, -1);
  return { startDate: start, endDate: end };
}

export function RequestDialog({
  toolId,
  toolName,
  ownerName,
  description,
  booked,
}: {
  toolId: Id<"tools">;
  toolName: string;
  ownerName: string;
  description: string;
  /** Every range the tool is blocked for from today on, including a loan that is still out. */
  booked: Range[];
}) {
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<Range>({ startDate: "", endDate: "" });
  const request = useConvexAction(api.loans.request);
  // Each opening is a session; a request only closes the session that sent it.
  const session = useRef(0);
  const today = todayIso();
  const latestStart = addDays(today, LIMITS.maxLeadDays);

  const { startDate, endDate } = range;
  const days = startDate && endDate ? daysBetween(startDate, endDate) + 1 : 0;
  const tooLong = days > LIMITS.maxLoanDays;
  const conflict = startDate && endDate ? booked.find((b) => rangesOverlap(b, range)) : undefined;
  const fullyBooked = startDate > latestStart;

  function onOpenChange(next: boolean) {
    // Closing is always allowed (even mid-request, e.g. offline): the request
    // still completes, and its toast says so.
    if (next) {
      session.current += 1;
      setRange(firstFreeRange(booked, todayIso()));
    }
    setOpen(next);
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const sentFrom = session.current;
    const ok = await request.execute({ toolId, startDate, endDate }, `Request sent to ${ownerName}`);
    if (ok && session.current === sentFrom) setOpen(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger render={<Button size="sm" />}>Request to borrow</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={onSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Borrow {toolName}</DialogTitle>
            <DialogDescription>
              {ownerName} gets a notification and can approve or decline. Dates are inclusive, up to{" "}
              {LIMITS.maxLoanDays} days.
            </DialogDescription>
          </DialogHeader>

          {description && <p className="rounded-lg bg-muted px-3 py-2 text-sm text-pretty">{description}</p>}

          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="start">From</Label>
              <Input
                id="start"
                type="date"
                required
                min={today}
                max={latestStart}
                value={startDate}
                aria-invalid={conflict ? true : undefined}
                aria-describedby="range-status"
                onChange={(e) =>
                  setRange((r) => ({
                    startDate: e.target.value,
                    endDate: e.target.value > r.endDate ? e.target.value : r.endDate,
                  }))
                }
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="end">Until</Label>
              <Input
                id="end"
                type="date"
                required
                min={startDate || today}
                value={endDate}
                aria-invalid={tooLong || conflict ? true : undefined}
                aria-describedby="range-status"
                onChange={(e) => setRange((r) => ({ ...r, endDate: e.target.value }))}
              />
            </div>
          </div>

          <p id="range-status" role="status" className={tooLong || conflict || fullyBooked ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
            {fullyBooked
              ? `Fully booked for the next ${LIMITS.maxLeadDays} days. Check back later.`
              : tooLong
              ? `That's ${days} days. The limit is ${LIMITS.maxLoanDays}.`
              : conflict
                ? `Those dates overlap a booking (${formatRange(conflict.startDate, conflict.endDate)}).`
                : days > 0
                  ? days === 1
                    ? "1 day"
                    : `${days} days`
                  : ""}
          </p>

          {booked.length > 0 && (
            <div className="rounded-lg border px-3 py-2 text-sm">
              <p className="font-medium">Already booked</p>
              <ul className="mt-1 text-muted-foreground">
                {booked.map((b) => (
                  <li key={`${b.startDate}|${b.endDate}`}>
                    {formatRange(b.startDate, b.endDate)}
                    {b.startDate <= today ? " (out now)" : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={request.pending || tooLong || fullyBooked || Boolean(conflict)}>
              {request.pending ? "Sending…" : "Send request"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
