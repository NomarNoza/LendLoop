import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

/**
 * Optimistic check only: redirects signed-out visitors away from the app
 * routes for a better UX. Real authorization happens in every Convex function.
 */
const isAppRoute = createRouteMatcher(["/tools(.*)", "/me(.*)", "/admin(.*)"]);

export default clerkMiddleware(async (auth, req) => {
  if (isAppRoute(req)) await auth.protect();
});

export const config = {
  matcher: [
    // Skip Next.js internals and static files, unless found in search params
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
    // Clerk's Frontend API proxy (used on hosts like *.vercel.app)
    "/__clerk/(.*)",
  ],
};
