import type { Metadata } from "next";
import { IncomingView } from "@/components/views/incoming-view";

export const metadata: Metadata = { title: "Incoming requests" };

// Rendered client-side behind the Convex auth gate, so navigation into it may block.
export const instant = false;

export default function Page() {
  return <IncomingView />;
}
