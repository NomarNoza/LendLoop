import type { Metadata } from "next";
import { BrowseView } from "@/components/views/browse-view";

export const metadata: Metadata = { title: "Browse tools" };

// Rendered client-side behind the Convex auth gate, so navigation into it may block.
export const instant = false;

export default function Page() {
  return <BrowseView />;
}
