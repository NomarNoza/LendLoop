import { CalendarCheck, HandHeart, ShieldCheck } from "lucide-react";
import { CatalogHint, HeaderAuth, HeroCta } from "@/components/landing-auth";
import { Logo } from "@/components/logo";
import { PublicCatalog } from "@/components/public-catalog";

const steps = [
  { icon: HandHeart, title: "List what you own", text: "Drills, ladders, tents, stand mixers: the stuff that sits in a closet 360 days a year." },
  { icon: CalendarCheck, title: "Request dates", text: "Pick a date range. The owner approves or declines, and you both get notified." },
  { icon: ShieldCheck, title: "Bring it back", text: "Friendly reminders if a loan runs late. Reliable neighbors earn a Trusted Lender badge." },
];

export default function LandingPage() {
  return (
    <>
      <header className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4">
        <Logo />
        <HeaderAuth />
      </header>

      <main className="flex-1">
        <section className="mx-auto max-w-6xl px-4 pt-14 pb-16 sm:pt-20">
          <p className="mb-4 text-sm font-medium text-primary">Your neighborhood tool shed</p>
          <h1 className="max-w-2xl text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            Borrow what you need. Lend what you don&apos;t.
          </h1>
          <p className="mt-5 max-w-xl text-lg text-muted-foreground text-pretty">
            LendLoop is a lending board for neighbors. Share the tools you rarely use and borrow the ones you need,
            without buying another drill.
          </p>
          <div className="mt-8">
            <HeroCta />
          </div>
        </section>

        <section className="border-y bg-card/60">
          <div className="mx-auto grid max-w-6xl gap-8 px-4 py-12 sm:grid-cols-3">
            {steps.map(({ icon: Icon, title, text }) => (
              <div key={title}>
                <Icon className="mb-3 size-5 text-primary" aria-hidden />
                <h2 className="font-medium">{title}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{text}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4 py-14" aria-labelledby="available-heading">
          <div className="mb-6">
            <h2 id="available-heading" className="text-xl font-semibold tracking-tight">
              Available right now
            </h2>
            <CatalogHint />
          </div>
          <PublicCatalog />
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
