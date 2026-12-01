"use client";

import { SignInButton, useAuth } from "@clerk/nextjs";
import { Authenticated, AuthLoading, Unauthenticated, useMutation, useQuery } from "convex/react";
import { LockKeyhole, PlugZap } from "lucide-react";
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
          <SignedOutState />
        </BareShell>
      </Unauthenticated>
      <Authenticated>
        <EnsureUser>{children}</EnsureUser>
      </Authenticated>
    </>
  );
}

/**
 * Convex says "not authenticated". If Clerk also has no session, the visitor
 * just needs to sign in. If Clerk does have one, Convex rejected the token
 * (e.g. the issuer domain is misconfigured): signing in again wouldn't help.
 */
function SignedOutState() {
  const { isLoaded, isSignedIn } = useAuth();
  if (isLoaded && isSignedIn) {
    return (
      <EmptyState icon={PlugZap} title="We couldn't connect your session">
        <p className="mb-4">
          You&apos;re signed in, but LendLoop couldn&apos;t verify the session. Reload the page; if it keeps happening, the
          app&apos;s Clerk and Convex settings need a look.
        </p>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </EmptyState>
    );
  }
  return (
    <EmptyState icon={LockKeyhole} title="Sign in to lend or borrow">
      <p className="mb-4">You need an account to see who has what and to request a loan.</p>
      <SignInButton mode="modal">
        <Button>Sign in</Button>
      </SignInButton>
    </EmptyState>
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
