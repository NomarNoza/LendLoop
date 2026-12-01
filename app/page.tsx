import { CatalogHint, HeaderAuth, HeroCta, RedirectAfterSignIn } from "@/components/landing-auth";
import { Logo } from "@/components/logo";
import { PublicCatalog } from "@/components/public-catalog";

const steps = [
  { title: "List what you own", text: "Drills, ladders, tents, stand mixers: the stuff that sits in a closet 360 days a year." },
  { title: "Request dates", text: "Pick a date range. The owner approves or declines, and you both get a note." },
  { title: "Bring it back", text: "A friendly reminder if a loan runs late. Reliable neighbors earn a Trusted Lender badge." },
];

export default function LandingPage() {
  return (
    <>
      <RedirectAfterSignIn />
      <header className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4">
        <Logo />
        <HeaderAuth />
      </header>

      <main className="flex-1">
        <section className="mx-auto grid max-w-6xl items-center gap-12 px-4 pt-10 pb-16 sm:pt-16 lg:grid-cols-[1.1fr_1fr] lg:gap-16 lg:pb-24">
          <div>
            <p className="mb-4 text-sm font-medium text-primary">Your neighborhood tool shed</p>
            <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
              Borrow what you need. Lend what you don&apos;t.
            </h1>
            <p className="mt-5 max-w-[34rem] text-lg text-muted-foreground text-pretty">
              LendLoop is a lending board for neighbors. Share the tools you rarely use and borrow the ones you need,
              without buying another drill.
            </p>
            <div className="mt-8 flex flex-col items-start gap-3">
              <HeroCta />
              <CatalogHint />
            </div>
          </div>
          <PublicCatalog />
        </section>

        <section aria-labelledby="how-heading" className="border-t bg-secondary/50">
          <div className="mx-auto max-w-6xl px-4 py-14">
            <h2 id="how-heading" className="text-sm font-medium text-muted-foreground">
              How it works
            </h2>
            <ol className="mt-6 grid gap-8 sm:grid-cols-3 sm:gap-10">
              {steps.map(({ title, text }, i) => (
                <li key={title} className="flex gap-4">
                  <span aria-hidden className="text-3xl leading-none font-semibold text-primary tabular-nums">
                    {i + 1}
                  </span>
                  <div>
                    <h3 className="font-medium">{title}</h3>
                    <p className="mt-1 text-sm text-muted-foreground">{text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </section>
      </main>

      <footer className="border-t">
        <div className="mx-auto max-w-6xl px-4 py-6 text-sm text-muted-foreground">
          LendLoop is a demo project. Be kind, bring things back clean.
        </div>
      </footer>
    </>
  );
}
