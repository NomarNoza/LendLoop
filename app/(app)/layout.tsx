import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { AppGate } from "@/components/providers/app-gate";

export default function SignedInLayout({ children }: { children: ReactNode }) {
  return (
    <AppGate>
      <AppShell>{children}</AppShell>
    </AppGate>
  );
}
