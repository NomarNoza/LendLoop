"use client";

import { SignInButton, UserButton, useAuth } from "@clerk/nextjs";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function HeaderAuth() {
  const { isLoaded, isSignedIn } = useAuth();
  if (!isLoaded) return <div className="h-8 w-20" />;
  if (isSignedIn) {
    return (
      <div className="flex items-center gap-3">
        <Link href="/tools" className={buttonVariants({ variant: "ghost" })}>
          Open LendLoop
        </Link>
        <UserButton />
      </div>
    );
  }
  return (
    <SignInButton mode="modal" forceRedirectUrl="/tools">
      <Button variant="ghost">Sign in</Button>
    </SignInButton>
  );
}

export function HeroCta() {
  const { isLoaded, isSignedIn } = useAuth();
  const cls = cn(buttonVariants({ size: "lg" }), "h-11 px-5 text-base");
  if (isLoaded && isSignedIn) {
    return (
      <Link href="/tools" className={cls}>
        Browse tools <ArrowRight />
      </Link>
    );
  }
  return (
    <SignInButton mode="modal" forceRedirectUrl="/tools">
      <Button size="lg" className="h-11 px-5 text-base">
        Sign in to lend or borrow <ArrowRight />
      </Button>
    </SignInButton>
  );
}

export function CatalogHint() {
  const { isLoaded, isSignedIn } = useAuth();
  if (!isLoaded || isSignedIn) return null;
  return <p className="text-sm text-muted-foreground">Sign in to see who&apos;s lending and to request dates.</p>;
}

/**
 * Sends the visitor into the app right after they sign in from the landing's
 * modal, however Clerk completed it (password, OAuth, email code). Someone who
 * arrives already signed in stays on the landing.
 */
export function RedirectAfterSignIn() {
  const { isLoaded, isSignedIn } = useAuth();
  const router = useRouter();
  const sawSignedOut = useRef(false);
  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) sawSignedOut.current = true;
    else if (sawSignedOut.current) router.replace("/tools");
  }, [isLoaded, isSignedIn, router]);
  return null;
}
