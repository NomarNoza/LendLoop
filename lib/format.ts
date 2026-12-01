import { ConvexError } from "convex/values";
import { CATEGORY_LABELS, CONDITION_LABELS, toIsoDate, type Category, type Condition } from "@/convex/lib/domain";

/** User-facing message for any error thrown by a Convex call. */
export function errorMessage(error: unknown): string {
  if (error instanceof ConvexError) {
    const data = error.data as { message?: string } | string;
    if (typeof data === "string") return data;
    if (data?.message) return data.message;
  }
  return "Something went wrong. Please try again.";
}

export const categoryLabel = (c: Category) => CATEGORY_LABELS[c];
export const conditionLabel = (c: Condition) => CONDITION_LABELS[c];

/** Today as the server sees it (UTC calendar date). */
export const todayIso = () => toIsoDate(Date.now());

const dateFmt = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });

export function formatDate(iso: string) {
  return dateFmt.format(new Date(`${iso}T00:00:00Z`));
}

export function formatRange(start: string, end: string) {
  return start === end ? formatDate(start) : `${formatDate(start)} – ${formatDate(end)}`;
}

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "2 days ago", "just now". */
export function timeAgo(ms: number, now = Date.now()) {
  const diff = ms - now;
  for (const [unit, size] of UNITS) {
    if (Math.abs(diff) >= size) return rtf.format(Math.round(diff / size), unit);
  }
  return "just now";
}
