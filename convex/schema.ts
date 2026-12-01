import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  vAutomationKind,
  vAutomationStatus,
  vCategory,
  vCondition,
  vLoanEventType,
  vLoanStatus,
  vOutboxStatus,
  vRole,
} from "./lib/validators";

export default defineSchema({
  /**
   * One row per Clerk user, created on first sign-in (users.store).
   * `role` lives here, server-side: the client never asserts its own role.
   */
  users: defineTable({
    tokenIdentifier: v.string(),
    /** Full name, shown only to admins. */
    name: v.string(),
    /** The only name other neighbors see: Clerk's given name, else "Neighbor". */
    publicName: v.optional(v.string()),
    email: v.optional(v.string()),
    role: vRole,
    trustedLender: v.boolean(),
  })
    .index("by_token", ["tokenIdentifier"])
    .index("by_email", ["email"]),

  /** Soft-deleted via `removedAt` so loan history keeps its references. */
  tools: defineTable({
    ownerId: v.id("users"),
    name: v.string(),
    category: vCategory,
    condition: vCondition,
    description: v.string(),
    removedAt: v.optional(v.number()),
    removedBy: v.optional(v.id("users")),
    /** Stable id for demo fixtures, so re-running the seed never duplicates them. */
    seedKey: v.optional(v.string()),
  })
    .index("by_owner", ["ownerId"])
    .index("by_removed", ["removedAt"])
    .index("by_removed_category", ["removedAt", "category"])
    .index("by_seed_key", ["seedKey"]),

  /** A borrow request and, once approved, the loan itself. */
  loans: defineTable({
    toolId: v.id("tools"),
    lenderId: v.id("users"),
    borrowerId: v.id("users"),
    startDate: v.string(), // YYYY-MM-DD (UTC calendar date)
    endDate: v.string(), // YYYY-MM-DD, inclusive
    status: vLoanStatus,
    decidedAt: v.optional(v.number()),
    returnedAt: v.optional(v.number()),
    cancelledAt: v.optional(v.number()),
    /** Machine-readable reason when the system (not a person) changed status. */
    systemReason: v.optional(v.string()),
  })
    .index("by_tool_status", ["toolId", "status"])
    .index("by_borrower", ["borrowerId"])
    .index("by_borrower_status", ["borrowerId", "status"])
    .index("by_lender", ["lenderId"])
    .index("by_lender_status", ["lenderId", "status"])
    .index("by_status_end", ["status", "endDate"]),

  /**
   * Transactional outbox for Convex -> n8n webhooks. A row is written in the
   * same transaction as the loan change, then delivered (and retried) by an
   * internal action. The payload is built fresh on each attempt, so a retry
   * uses the recipient's current email, not the one they had at enqueue time.
   */
  outbox: defineTable({
    eventId: v.string(),
    loanId: v.id("loans"),
    type: vLoanEventType,
    recipientRole: v.union(v.literal("lender"), v.literal("borrower")),
    reason: v.optional(v.string()),
    status: vOutboxStatus,
    /** Attempts started (counted when the lease is taken, so crashes use up the budget too). */
    attempts: v.number(),
    /** Generation of the attempt holding the lease; only it may record a failure. */
    generation: v.optional(v.number()),
    lastError: v.optional(v.string()),
    nextAttemptAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
  })
    .index("by_event", ["eventId"])
    .index("by_status", ["status"])
    .index("by_status_next", ["status", "nextAttemptAt"])
    .index("by_loan", ["loanId"]),

  /**
   * What n8n reported back: notifications delivered, reminders sent, and
   * workflow errors. `idempotencyKey` is unique (enforced in code), so a
   * retried write-back updates the existing row instead of adding another.
   */
  automationEvents: defineTable({
    idempotencyKey: v.string(),
    kind: vAutomationKind,
    status: vAutomationStatus,
    loanId: v.optional(v.id("loans")),
    at: v.number(),
    channel: v.optional(v.string()),
    detail: v.optional(v.string()),
    attempts: v.number(),
    /** n8n execution that holds the current claim, and the token it must report back with. */
    claimedBy: v.optional(v.string()),
    claimToken: v.optional(v.string()),
    /** Every token ever issued for this key (bounded), so a late "sent" can be verified. */
    issuedTokens: v.optional(v.array(v.string())),
  })
    .index("by_key", ["idempotencyKey"])
    .index("by_loan", ["loanId"])
    .index("by_kind_status", ["kind", "status"]),

  /**
   * The mock channel's mailbox. Delivering a message and recording it as sent
   * happen in one transaction keyed by the message key, so the mock channel is
   * exactly-once even if n8n crashes and retries. A real channel replaces this
   * with a provider call that honors the same key.
   */
  messages: defineTable({
    key: v.string(),
    kind: vAutomationKind,
    loanId: v.id("loans"),
    to: v.string(),
    subject: v.string(),
    text: v.string(),
    at: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_loan", ["loanId"]),
});
