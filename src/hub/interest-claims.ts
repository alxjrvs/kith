import { and, eq, isNull, sql } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import { requireGuildId } from "../db/settings.ts";
import { throughGovernor } from "../discord/governor.ts";
import { searchGuildMembers } from "../discord/rest.ts";
import { adminUser, dmOnce, runnerOf } from "../discord/admin-dm.ts";
import { escapeMarkdown } from "../discord/markdown.ts";
import { rememberUser } from "../db/users.ts";
import { joinForming } from "../campaigns/forming-signup.ts";
import { rearm } from "../jobs/arm.ts";
import type { InteractionUser } from "../discord/types.ts";
import { atTheDoor, checkLater, isProvisional } from "./server-door.ts";
import { roleJob } from "./game-role.ts";

/**
 * "I'm interested" from somebody who fell off Discord sign-in, by typed
 * username (Jrvs, 2026-12-09). Sign-in is always tried first; this is the
 * fallback. A claim is not an identity: it holds no seat and gives no role
 * until Discord vouches for the name, which is one of two moments:
 *
 * - somebody signs in to Kith with that username (`confirmClaimsFor`), or
 * - Kith finds exactly that username in the Kith server when the claim lands.
 *
 * Either way it becomes an ordinary Interested signup for that Discord id,
 * through the same door every signup goes through.
 */
export type ClaimTarget = "campaign_forming" | "game_day";
export const TELL_JOB = "interest.tell";
/** No single listing collects more unconfirmed names than this. */
const MAX_UNCONFIRMED = 50;

/**
 * A Discord username as people type it, or undefined. New-style usernames are
 * 2 to 32 of a-z, 0-9, `_` and `.`, with no `..`. An old `name#1234` tag is
 * refused, since Discord no longer looks people up that way.
 */
export function normaliseUsername(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9_.]{2,32}$/.test(name) || name.includes("..")) return undefined;
  return name;
}

export type ClaimOutcome = "noted" | "already" | "full";

export async function addClaim(
  env: Env,
  targetType: ClaimTarget,
  targetId: string,
  username: string,
): Promise<ClaimOutcome> {
  const d = db(env);
  const waiting = await d
    .select({ n: sql<number>`count(*)` })
    .from(schema.interestClaims)
    .where(
      and(
        eq(schema.interestClaims.targetType, targetType),
        eq(schema.interestClaims.targetId, targetId),
        isNull(schema.interestClaims.confirmedBy),
      ),
    )
    .get();
  if ((waiting?.n ?? 0) >= MAX_UNCONFIRMED) {
    console.warn("interest: claim refused, listing full of unconfirmed names", targetType, targetId);
    return "full";
  }
  const id = crypto.randomUUID();
  const inserted = await d
    .insert(schema.interestClaims)
    .values({ id, targetType, targetId, username })
    .onConflictDoNothing()
    .returning({ id: schema.interestClaims.id });
  if (inserted.length === 0) return "already";
  console.log("interest: unconfirmed claim noted", targetType, targetId, id);
  await rearm(d, [{ id: `${TELL_JOB}:${id}`, kind: TELL_JOB, payload: { claimId: id }, runAt: Math.floor(Date.now() / 1000) }]);
  return "noted";
}

/**
 * Make a claim a real Interested signup for `actor`. The door (server-door.ts)
 * lets them in and shows their invite if they're not in the server yet.
 */
async function confirm(env: Env, claim: typeof schema.interestClaims.$inferSelect, actor: InteractionUser): Promise<void> {
  await rememberUser(env, actor);
  try {
    await atTheDoor(env, actor.id);
  } catch (error) {
    console.warn("interest: membership check failed; checking again later", actor.id, error);
    await checkLater(env, actor.id);
  }
  if (claim.targetType === "campaign_forming") {
    const outcome = await joinForming(env, claim.targetId, actor.id, "interested");
    if (outcome === "interested" && !(await isProvisional(env, actor.id))) {
      await rearm(db(env), [roleJob(actor.id, claim.targetId)]);
    }
    console.log("interest: claim confirmed", claim.id, outcome);
  } else {
    const lock = env.SESSION_LOCK.get(env.SESSION_LOCK.idFromName(claim.targetId));
    await lock.takeSeat({ gameDayId: claim.targetId, actor, prefer: "interested" });
    console.log("interest: claim confirmed", claim.id, "game-day");
  }
  await db(env)
    .update(schema.interestClaims)
    .set({ confirmedBy: actor.id, confirmedAt: Math.floor(Date.now() / 1000) })
    .where(eq(schema.interestClaims.id, claim.id));
}

/** Somebody just signed in: any names they left while signed out are theirs now. */
export async function confirmClaimsFor(env: Env, user: InteractionUser): Promise<number> {
  const username = normaliseUsername(user.username);
  if (!username) return 0;
  const claims = await db(env)
    .select()
    .from(schema.interestClaims)
    .where(and(eq(schema.interestClaims.username, username), isNull(schema.interestClaims.confirmedBy)))
    .all();
  for (const claim of claims) {
    try {
      await confirm(env, claim, user);
    } catch (error) {
      // A table that stopped taking signups, say. The claim stays, unconfirmed.
      console.warn("interest: could not confirm claim on sign-in", claim.id, error);
    }
  }
  return claims.length;
}

/** Exactly that username, in the Kith server, if Discord will say. */
async function memberNamed(env: Env, username: string): Promise<InteractionUser | undefined> {
  try {
    const guildId = await requireGuildId(env);
    const found = await throughGovernor(env, guildId, () => searchGuildMembers(env, guildId, username));
    const match = found.find((m) => m.user.username.toLowerCase() === username);
    return match
      ? { id: match.user.id, username: match.user.username, global_name: match.user.global_name ?? null, avatar: match.user.avatar ?? null }
      : undefined;
  } catch (error) {
    console.warn("interest: member search failed (Server Members intent?)", error);
    return undefined;
  }
}

async function targetName(env: Env, targetType: ClaimTarget, targetId: string): Promise<string> {
  const d = db(env);
  if (targetType === "campaign_forming") {
    const row = await d.select({ name: schema.campaigns.name }).from(schema.campaigns).where(eq(schema.campaigns.id, targetId)).get();
    return row?.name ?? targetId;
  }
  const row = await d
    .select({ title: schema.gameDays.title, game: schema.games.name })
    .from(schema.gameDays)
    .leftJoin(schema.games, eq(schema.gameDays.gameId, schema.games.id))
    .where(eq(schema.gameDays.id, targetId))
    .get();
  return row?.title ?? row?.game ?? "a game day";
}

/**
 * The job: try to confirm the claim from the server's member list, then tell
 * whoever runs the game (and Kith's admin) by DM what happened. Never the
 * person who typed the name: the bot DMs only those who run games.
 */
export async function tellAboutClaim(env: Env, claimId: string): Promise<void> {
  const claim = await db(env).select().from(schema.interestClaims).where(eq(schema.interestClaims.id, claimId)).get();
  if (!claim) return;

  let confirmedNow = false;
  if (!claim.confirmedBy) {
    const member = await memberNamed(env, claim.username);
    if (member) {
      await confirm(env, claim, member);
      confirmedNow = true;
    }
  }

  const name = escapeMarkdown(await targetName(env, claim.targetType, claim.targetId));
  const handle = `@${escapeMarkdown(claim.username)}`;
  const content =
    confirmedNow || claim.confirmedBy
      ? `**${handle}** is Interested in **${name}**. They didn't finish signing in, but they typed their Discord username and they're in the Kith server under it, so they're signed up as Interested and have the game's role.`
      : `Someone says they're **${handle}** on Discord and is Interested in **${name}**. They didn't finish signing in, so it isn't confirmed: no seat, no role. It becomes a real Interested signup when ${handle} signs in to Kith.`;

  const runner = await runnerOf(env, claim.targetType === "campaign_forming" ? { campaignId: claim.targetId } : { gameDayId: claim.targetId });
  const recipients = new Set([runner, await adminUser(env)].filter((id): id is string => Boolean(id)));
  if (recipients.size === 0) console.warn("interest: nobody to tell about claim", claimId);
  for (const to of recipients) {
    const sent = await dmOnce(env, {
      to,
      targetId: `interest-claim:${claimId}`,
      label: `tell:${to}`,
      payload: { content, components: [], allowed_mentions: { parse: [], roles: [] } },
    });
    console.log("interest: told", claimId, to, sent.outcome);
  }
}
