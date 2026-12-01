"use client";

import { UserButton } from "@clerk/nextjs";
import { useQuery } from "convex/react";
import { BadgeCheck } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Logo } from "@/components/logo";
import { api } from "@/convex/_generated/api";
import { useViewer } from "@/hooks/use-viewer";
import { cn } from "@/lib/utils";

function NavLink({ href, children, count }: { href: string; children: ReactNode; count?: number }) {
  const pathname = usePathname();
  const active = pathname === href || pathname.startsWith(`${href}/`);
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap transition-colors",
        active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
      {count ? (
        <span className="rounded-full bg-primary px-1.5 text-[11px] leading-4 font-semibold text-primary-foreground">
          {count}
          <span className="sr-only"> pending</span>
        </span>
      ) : null}
    </Link>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const viewer = useViewer();
  const pending = useQuery(api.loans.incomingPendingCount);

  return (
    <>
      <header className="sticky top-0 z-30 border-b bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4">
          <Logo href="/tools" />
          <nav aria-label="Main" className="-mx-1 flex flex-1 items-center gap-0.5 overflow-x-auto px-1">
            <NavLink href="/tools">Browse</NavLink>
            <NavLink href="/me/listings">My listings</NavLink>
            <NavLink href="/me/requests">My requests</NavLink>
            <NavLink href="/me/incoming" count={pending}>
              Incoming
            </NavLink>
            {viewer.role === "admin" && <NavLink href="/admin">Admin</NavLink>}
          </nav>
          <div className="flex items-center gap-2">
            {viewer.trustedLender && (
              <BadgeCheck className="size-4 text-amber-600" aria-label="You are a Trusted Lender" />
            )}
            <span className="hidden text-sm text-muted-foreground sm:inline">{viewer.firstName}</span>
            <UserButton />
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">{children}</main>
    </>
  );
}
