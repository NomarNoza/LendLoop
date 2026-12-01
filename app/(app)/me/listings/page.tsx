import type { Metadata } from "next";
import { MyListingsView } from "@/components/views/my-listings-view";

export const metadata: Metadata = { title: "My listings" };

// Rendered client-side behind the Convex auth gate, so navigation into it may block.
export const instant = false;

export default function Page() {
  return <MyListingsView />;
}
