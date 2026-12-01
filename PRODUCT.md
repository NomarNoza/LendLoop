# Product

## Register

product

## Users
Neighbors on the same street or building who own tools they rarely use and occasionally need one they don't own. They open LendLoop on a phone or laptop for a minute or two: to see what's available, ask for a date range, or answer a request. Lenders check "Incoming" when notified; a small number of neighborhood admins moderate listings and watch that the automations are healthy. The reviewers of this take-home (Fluence engineers) are a second audience: they will click every view, so every state must look intentional.

## Product Purpose
A lending board that replaces a group-chat thread: list a tool, request it for dates, approve or decline, mark it returned. Notifications and overdue reminders run in the background via n8n. Success is a loan that goes from request to return without anyone having to ask "who has my ladder?".

## Brand Personality
Warm, practical, trustworthy. The feel of a well-kept neighborhood hardware-store notice board: friendly without being cute, plain-spoken, calm. Copy is short and human ("Got the Circular saw back?"), never corporate or salesy.

## Anti-references
- Generic SaaS templates: gradient heroes, big hero metrics, identical icon-card grids, the "AI made this" look.
- Classified-ads marketplaces: dense, cluttered, banner-heavy listing pages.
- Corporate dashboards: cold gray-on-gray tables as the default surface.

## Design Principles
1. **The next action is obvious.** Each screen has one primary job (request, decide, return); its action is the most visible thing on it.
2. **Status at a glance.** Availability, loan status and automation activity read in one look, with consistent color meaning across every view.
3. **Calm by default, loud only when late.** Neutral surfaces; color is reserved for state, and urgency (overdue, failures) is the only thing allowed to shout.
4. **Neighborly, not salesy.** Plain words, first names, no marketing filler.
5. **Every state is designed.** Loading, empty, error and permission-denied states get the same care as the happy path.

## Accessibility & Inclusion
WCAG 2.2 AA: text contrast ≥ 4.5:1 (3:1 for large text and UI), full keyboard navigation with visible focus, status never conveyed by color alone (always a text label), respects `prefers-reduced-motion`, touch targets at least 24px (WCAG 2.5.8), and 36 to 40px for buttons on touch screens.
