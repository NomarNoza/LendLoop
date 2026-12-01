"use client";

import { SignInButton } from "@clerk/nextjs";
import { Authenticated, AuthLoading, Unauthenticated, useMutation, useQuery } from "convex/react";
import { LockKeyhole } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Logo } from "@/components/logo";
import { EmptyState, ListSkeleton } from "@/components/states";
import { Button } from "@/components/ui/button";
import { api } from "@/convex/_generated/api";
import { ViewerContext } from "@/hooks/use-viewer";
import { errorMessage } from "@/lib/format";

/**
 * Client-side gate for the signed-in area. The proxy already redirects
 * signed-out visitors; this waits until Convex has validated the Clerk token
 * and the user row exists before any user-scoped query runs.
 */
export function AppGate({ children }: { children: ReactNode }) {
  return (
    <>
      <AuthLoading>
        <BareShell>
          <ListSkeleton />
        </BareShell>
      </AuthLoading>
      <Unauthenticated>
        <BareShell>
          <EmptyState icon={LockKeyhole} title="Sign in to lend or borrow">
            <p className="mb-4">You need an account to see who has what and to request a loan.</p>
            <SignInButton mode="modal">
              <Button>Sign in</Button>
            </SignInButton>
          </EmptyState>
        </BareShell>
      </Unauthenticated>
      <Authenticated>
        <EnsureUser>{children}</EnsureUser>
      </Authenticated>
    </>
  );
}

function BareShell({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="border-b">
        <div className="mx-auto flex h-14 max-w-6xl items-center px-4">
          <Logo />
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">{children}</main>
    </>
  );
}

function EnsureUser({ children }: { children: ReactNode }) {
  const store = useMutation(api.users.store);
  const me = useQuery(api.users.me);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    store({}).catch((e) => setError(errorMessage(e)));
  }, [store]);

  if (error) {
    return (
      <BareShell>
        <EmptyState icon={LockKeyhole} title="We couldn't set up your account">
          {error}
        </EmptyState>
      </BareShell>
    );
  }
  if (!me) {
    return (
      <BareShell>
        <ListSkeleton />
      </BareShell>
    );
  }
  return <ViewerContext.Provider value={me}>{children}</ViewerContext.Provider>;
}
