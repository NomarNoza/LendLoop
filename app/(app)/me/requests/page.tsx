import type { Metadata } from "next";
import { MyRequestsView } from "@/components/views/my-requests-view";

export const metadata: Metadata = { title: "My requests" };

// Rendered client-side behind the Convex auth gate, so navigation into it may block.
export const instant = false;

export default function Page() {
  return <MyRequestsView />;
}
