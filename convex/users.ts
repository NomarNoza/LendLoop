import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { firstName } from "./lib/domain";
import { appError } from "./lib/errors";
import { identityMutation, publicQuery } from "./lib/functions";

/**
 * Called by the client right after Clerk sign-in. Creates the user row (role
 * "user") or refreshes name/email from the verified JWT. The role is never
 * read from client input.
 */
export const store = identityMutation({
  args: {},
  handler: async (ctx) => {
    const { identity } = ctx;
    const name =
      identity.name?.trim() ||
      [identity.givenName, identity.familyName].filter(Boolean).join(" ").trim() ||
      identity.email?.split("@")[0] ||
      "Neighbor";
    const email = identity.email?.toLowerCase();

    const existing = await ctx.db
      .query("users")
      .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
      .unique();

    if (existing) {
      if (existing.name !== name || existing.email !== email) {
        await ctx.db.patch(existing._id, { name, email });
      }
      return existing._id;
    }

    return await ctx.db.insert("users", {
      tokenIdentifier: identity.tokenIdentifier,
      name,
      email,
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
      firstName: firstName(user.name),
      role: user.role,
      trustedLender: user.trustedLender,
    };
  },
});

/**
 * Bootstrap or revoke admins. Internal: callable only from the Convex CLI or
 * dashboard, e.g.
 *   npx convex run users:setRole '{"email":"you@example.com","role":"admin"}'
 */
export const setRole = internalMutation({
  args: { email: v.string(), role: v.union(v.literal("admin"), v.literal("user")) },
  handler: async (ctx, { email, role }) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", email.toLowerCase()))
      .unique();
    if (!user) {
      throw appError("NOT_FOUND", `No user with email ${email}. Sign in to the app once first.`);
    }
    await ctx.db.patch(user._id, { role });
    return { userId: user._id, role };
  },
});
