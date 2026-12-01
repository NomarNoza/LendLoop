"use client";

import { useState, type FormEvent } from "react";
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
import { LIMITS, daysBetween, toIsoDate } from "@/convex/lib/domain";
import { useConvexAction } from "@/hooks/use-convex-action";
import { formatRange, todayIso } from "@/lib/format";

const addDays = (iso: string, n: number) => toIsoDate(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000);

export function RequestDialog({
  toolId,
  toolName,
  ownerName,
  upcoming,
}: {
  toolId: Id<"tools">;
  toolName: string;
  ownerName: string;
  upcoming: { startDate: string; endDate: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [startDate, setStart] = useState("");
  const [endDate, setEnd] = useState("");
  const request = useConvexAction(api.loans.request);
  const today = todayIso();

  const days = startDate && endDate ? daysBetween(startDate, endDate) + 1 : 0;
  const tooLong = days > LIMITS.maxLoanDays;

  function onOpenChange(next: boolean) {
    if (next) {
      const t = todayIso();
      setStart(t);
      setEnd(addDays(t, 2));
    }
    setOpen(next);
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const ok = await request.execute({ toolId, startDate, endDate }, `Request sent to ${ownerName}`);
    if (ok) setOpen(false);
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

          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="start">From</Label>
              <Input
                id="start"
                type="date"
                required
                min={today}
                max={addDays(today, LIMITS.maxLeadDays)}
                value={startDate}
                onChange={(e) => {
                  setStart(e.target.value);
                  if (e.target.value > endDate) setEnd(e.target.value);
                }}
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
                aria-invalid={tooLong || undefined}
                onChange={(e) => setEnd(e.target.value)}
              />
            </div>
          </div>

          {tooLong ? (
            <p className="text-sm text-destructive">
              That&apos;s {days} days. The limit is {LIMITS.maxLoanDays}.
            </p>
          ) : (
            days > 0 && (
              <p className="text-sm text-muted-foreground">{days === 1 ? "1 day" : `${days} days`}</p>
            )
          )}

          {upcoming.length > 0 && (
            <div className="rounded-lg bg-muted px-3 py-2 text-sm">
              <p className="font-medium">Already booked</p>
              <ul className="mt-1 text-muted-foreground">
                {upcoming.map((b) => (
                  <li key={b.startDate}>{formatRange(b.startDate, b.endDate)}</li>
                ))}
              </ul>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={request.pending || tooLong}>
              {request.pending ? "Sending…" : "Send request"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
