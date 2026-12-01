import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Safety net for the outbox: scheduled actions run at most once, so a delivery
// interrupted mid-flight would otherwise stay pending forever.
crons.interval("re-queue stuck outbox deliveries", { minutes: 2 }, internal.notifications.sweep);

export default crons;
