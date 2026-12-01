import Link from "next/link";

export function Logo({ href = "/" }: { href?: string }) {
  return (
    <Link href={href} className="flex items-center gap-2 font-semibold tracking-tight">
      <span aria-hidden className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
          <path d="M7 12a5 5 0 0 1 5-5h1a4 4 0 0 1 0 8h-2" />
          <path d="M17 12a5 5 0 0 1-5 5h-1a4 4 0 0 1 0-8h2" />
        </svg>
      </span>
      LendLoop
    </Link>
  );
}
