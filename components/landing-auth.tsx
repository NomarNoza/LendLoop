"use client";

import { SignInButton, UserButton, useAuth } from "@clerk/nextjs";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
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
  if (isLoaded && isSignedIn) {
    return (
      <p className="mt-1 text-sm text-muted-foreground">
        <Link href="/tools" className="font-medium text-primary underline-offset-4 hover:underline">
          Open Browse
        </Link>{" "}
        to see details and request a loan.
      </p>
    );
  }
  return <p className="mt-1 text-sm text-muted-foreground">Sign in to see details and request a loan.</p>;
}
