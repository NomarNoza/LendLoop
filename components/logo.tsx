import Link from "next/link";

/** Two interlocking rings: something passes from one neighbor to the next and comes back. */
export function LogoMark({ className = "size-7" }: { className?: string }) {
  return (
    <span aria-hidden className={`flex items-center justify-center rounded-lg bg-primary text-primary-foreground ${className}`}>
      <svg viewBox="0 0 24 24" className="size-[70%]" fill="none" stroke="currentColor" strokeWidth="2.25">
        <circle cx="9" cy="12" r="5" />
        <circle cx="15" cy="12" r="5" />
      </svg>
    </span>
  );
}

export function Logo({ href = "/" }: { href?: string }) {
  return (
    <Link href={href} className="flex shrink-0 items-center gap-2 rounded-md font-semibold tracking-tight outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <LogoMark />
      LendLoop
    </Link>
  );
}
