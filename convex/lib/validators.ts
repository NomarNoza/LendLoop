import { literals } from "convex-helpers/validators";
import {
  AUTOMATION_KINDS,
  AUTOMATION_STATUSES,
  CATEGORIES,
  CONDITIONS,
  LOAN_EVENT_TYPES,
  LOAN_STATUSES,
} from "./domain";

export const vCategory = literals(...CATEGORIES);
export const vCondition = literals(...CONDITIONS);
export const vLoanStatus = literals(...LOAN_STATUSES);
export const vLoanEventType = literals(...LOAN_EVENT_TYPES);
export const vAutomationKind = literals(...AUTOMATION_KINDS);
export const vAutomationStatus = literals(...AUTOMATION_STATUSES);
export const vRole = literals("admin", "user");
export const vOutboxStatus = literals("pending", "sent", "failed");
