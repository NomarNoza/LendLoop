import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { publicNameOf } from "./lib/domain";
import { appError } from "./lib/errors";
import { identityMutation, publicQuery } from "./lib/functions";

type Claims = { name?: string; givenName?: string; familyName?: string };

/** Full name for admins. Never derived from the email address. */
function fullName(identity: Claims) {
  const name =
    identity.name?.trim() || [identity.givenName, identity.familyName].filter(Boolean).join(" ").trim();
  return name && !name.includes("@") ? name : "Neighbor";
}

/**
 * The name other neighbors see: the verified given name (Clerk's `given_name`
 * claim) and nothing else. A surname-only profile, or a token without the
 * claim, shows as "Neighbor" rather than guessing from the full name.
 */
function publicName(identity: Claims) {
  const given = identity.givenName?.trim().split(/\s+/)[0];
  return given && !/[@+]/.test(given) ? given : "Neighbor";
}

/**
 * Called by the client right after Clerk sign-in. Creates the user row (role
 * "user") or refreshes names/email from the verified JWT. The role is never
 * read from client input.
 */
export const store = identityMutation({
  args: {},
  handler: async (ctx) => {
    const { identity } = ctx;
    const profile = {
      name: fullName(identity),
      publicName: publicName(identity),
      email: identity.email?.toLowerCase(),
    };

    const existing = await ctx.db
      .query("users")
      .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
      .unique();

    if (existing) {
      if (existing.name !== profile.name || existing.publicName !== profile.publicName || existing.email !== profile.email) {
        await ctx.db.patch(existing._id, profile);
      }
      return existing._id;
    }

    return await ctx.db.insert("users", {
      tokenIdentifier: identity.tokenIdentifier,
      ...profile,
      role: "user",
      trustedLender: false,
    });
  },
});

/** The signed-in user's own profile, or null while signed out / not stored yet. */
export const me = publicQuery({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const user = await ctx.db
      .query("users")
      .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
      .unique();
    if (!user) return null;
    return {
      _id: user._id,
      name: user.name,
      firstName: publicNameOf(user),
      role: user.role,
      trustedLender: user.trustedLender,
    };
  },
});

/**
 * Step 1 of granting a role, from the Convex CLI:
 *   npx convex run users:findByEmail '{"email":"you@example.com"}'
 * Shows every matching profile with its Clerk subject, so the operator picks
 * the right account even if an email address was reused.
 */
export const findByEmail = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    const users = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", email.toLowerCase()))
      .collect();
    return users.map((u) => ({
      userId: u._id,
      name: u.name,
      role: u.role,
      clerkSubject: u.tokenIdentifier.split("|").pop(),
      createdAt: new Date(u._creationTime).toISOString(),
    }));
  },
});

/**
 * Step 2: grant or revoke by the immutable user id (not by email, which can
 * change in Clerk or be reassigned). Internal: CLI or dashboard only.
 *   npx convex run users:setRole '{"userId":"<id from step 1>","role":"admin"}'
 */
export const setRole = internalMutation({
  args: { userId: v.id("users"), role: v.union(v.literal("admin"), v.literal("user")) },
  handler: async (ctx, { userId, role }) => {
    const user = await ctx.db.get(userId);
    if (!user) throw appError("NOT_FOUND", "No user with that id.");
    await ctx.db.patch(userId, { role });
    return { userId, name: user.name, role };
  },
});
