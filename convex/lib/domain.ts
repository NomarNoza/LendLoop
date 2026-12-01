/**
 * Pure domain constants and helpers shared by Convex functions and the UI.
 * Nothing in this file may import server-only code.
 */

export const CATEGORIES = [
  "power_tools",
  "hand_tools",
  "garden",
  "kitchen",
  "camping",
  "cleaning",
  "sports",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
  power_tools: "Power tools",
  hand_tools: "Hand tools",
  garden: "Garden",
  kitchen: "Kitchen",
  camping: "Camping",
  cleaning: "Cleaning",
  sports: "Sports",
  other: "Other",
};

export const CONDITIONS = ["new", "like_new", "good", "fair", "worn"] as const;
export type Condition = (typeof CONDITIONS)[number];

export const CONDITION_LABELS: Record<Condition, string> = {
  new: "New",
  like_new: "Like new",
  good: "Good",
  fair: "Fair",
  worn: "Worn but works",
};

/**
 * Loan lifecycle:
 *   pending -> approved | declined | cancelled
 *   approved -> returned
 * "Overdue" is derived (approved and endDate < today), never stored.
 */
export const LOAN_STATUSES = [
  "pending",
  "approved",
  "declined",
  "cancelled",
  "returned",
] as const;
export type LoanStatus = (typeof LOAN_STATUSES)[number];

/** Event types sent to the n8n "request notification" workflow. */
export const LOAN_EVENT_TYPES = [
  "loan.requested",
  "loan.approved",
  "loan.declined",
  "loan.cancelled",
  "loan.returned",
] as const;
export type LoanEventType = (typeof LOAN_EVENT_TYPES)[number];

export const AUTOMATION_KINDS = [
  "request_notification",
  "overdue_reminder",
  "workflow_error",
] as const;
export type AutomationKind = (typeof AUTOMATION_KINDS)[number];

export const AUTOMATION_STATUSES = ["claimed", "sent", "failed"] as const;
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number];

export const LIMITS = {
  toolNameMin: 2,
  toolNameMax: 80,
  descriptionMax: 500,
  /** Longest loan a neighbor can request, in days (inclusive range). */
  maxLoanDays: 30,
  /** How far ahead a loan can start, in days. */
  maxLeadDays: 90,
  /** Convex -> n8n webhook delivery attempts before an outbox row is marked failed. */
  maxDeliveryAttempts: 5,
  /**
   * Open requests a single tool can collect. Keeps every mutation that fans out
   * notifications (remove listing, approve) far below Convex's per-transaction limits.
   */
  maxPendingPerTool: 25,
} as const;

// ---------------------------------------------------------------------------
// Dates. Loans use calendar dates ("YYYY-MM-DD", UTC) so they compare as
// strings and avoid timezone drift between browser, Convex and n8n.
// ---------------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function toIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (both ISO dates). Negative if `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export function rangesOverlap(
  a: { startDate: string; endDate: string },
  b: { startDate: string; endDate: string },
): boolean {
  return a.startDate <= b.endDate && b.startDate <= a.endDate;
}

export function addDays(iso: string, days: number): string {
  return toIsoDate(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000);
}

/**
 * The dates a loan actually blocks. An approved loan that has started stays out
 * until someone marks it returned, so an overdue loan occupies the tool through
 * today even though its agreed end date has passed.
 */
export function occupiedRange(
  loan: { status: LoanStatus; startDate: string; endDate: string },
  today: string,
): { startDate: string; endDate: string } {
  const started = loan.status === "approved" && loan.startDate <= today;
  return {
    startDate: loan.startDate,
    endDate: started && loan.endDate < today ? today : loan.endDate,
  };
}

/**
 * The "today" every read uses: always the server's UTC date. Queries also
 * accept the client's UTC date as an argument, but only as a refresh signal:
 * when it changes at midnight the subscription re-runs (Convex re-runs a query
 * when its arguments or data change, not when the clock moves). The value
 * itself is ignored, so a device with a wrong clock can't change what anyone
 * sees or which actions are offered.
 */
export function serverToday(_refreshSignal: string | undefined, nowMs: number): string {
  return toIsoDate(nowMs);
}

export function isOverdue(
  loan: { status: LoanStatus; endDate: string },
  today: string,
): boolean {
  return loan.status === "approved" && loan.endDate < today;
}

/**
 * The only name other neighbors ever see. Uses the stored public (given) name;
 * for older rows without one, the first word of the full name, unless it is
 * really the email's local part (an email-derived legacy name), in which case
 * "Neighbor".
 */
export function publicNameOf(
  user: { name: string; publicName?: string; email?: string } | null | undefined,
): string {
  if (!user) return "Neighbor";
  // Current rows: the verified given name, stored at sign-in. Trust it.
  if (user.publicName !== undefined) return firstName(user.publicName);
  // Legacy rows (before publicName existed): mask names that were derived from the email.
  const candidate = firstName(user.name);
  const local = user.email?.split("@")[0]?.toLowerCase();
  if (local && (candidate.toLowerCase() === local || user.name.trim().toLowerCase() === local)) return "Neighbor";
  return candidate;
}

/**
 * First name only: the most we ever show or send about another person.
 * Anything that looks like an email address or handle falls back to "Neighbor".
 */
export function firstName(fullName: string): string {
  const first = fullName.trim().split(/\s+/)[0];
  if (!first || /[@+]/.test(first)) return "Neighbor";
  return first;
}
