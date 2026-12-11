import { and, eq, isNull, sql } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import { circleOfCampaign, circleOfGameDay } from "../circles/index.ts";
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
import { listingFor } from "./listings.ts";
import { ANONYMOUS } from "./visibility.ts";
import { campaignTarget, dayTarget, track } from "../obs/funnel.ts";

function claimTarget(targetType: ClaimTarget, targetId: string): string {
  return targetType === "campaign_forming" ? campaignTarget(targetId) : dayTarget(targetId);
}

/**
 * "I'm interested" from somebody who fell off Discord sign-in, by typed
 * username (Jrvs, 2026-12-09). Sign-in is always tried first; this is the
 * fallback. A claim is not an identity: it holds no seat and gives no role
 * until Discord vouches for the name, which is when somebody signs in to Kith
 * with that username (`confirmClaimsFor`). Then it becomes an ordinary
 * Interested signup for that Discord id, through the same door every signup
 * goes through.
 *
 * Finding that username in the Kith server is *not* a confirmation, only a
 * hint for the GM: anybody can type a member's name, and a typed name that
 * signed a member up and gave them a role would be an identity system of its
 * own. (Discord is the only one.)
 */
export type ClaimTarget = "campaign_forming" | "game_day";
export const TELL_JOB = "interest.tell";
export const CONFIRM_JOB = "interest.confirm";
/** No single listing collects more typed names than this. */
const MAX_PER_LISTING = 50;
/** Nor Kith more than this in an hour, across every listing: each one DMs a GM. */
const MAX_PER_HOUR = 30;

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

export type ClaimOutcome = "noted" | "already" | "full" | "busy";

export async function addClaim(
  env: Env,
  targetType: ClaimTarget,
  targetId: string,
  username: string,
): Promise<ClaimOutcome> {
  const d = db(env);
  const onListing = await d
    .select({ n: sql<number>`count(*)` })
    .from(schema.interestClaims)
    .where(and(eq(schema.interestClaims.targetType, targetType), eq(schema.interestClaims.targetId, targetId)))
    .get();
  if ((onListing?.n ?? 0) >= MAX_PER_LISTING) {
    console.warn("interest: claim refused, listing full of typed names", targetType, targetId);
    return "full";
  }
  const lastHour = await d
    .select({ n: sql<number>`count(*)` })
    .from(schema.interestClaims)
    .where(sql`${schema.interestClaims.createdAt} > unixepoch() - 3600`)
    .get();
  if ((lastHour?.n ?? 0) >= MAX_PER_HOUR) {
    console.warn("interest: claim refused, too many typed names this hour");
    return "busy";
  }
  const id = crypto.randomUUID();
  const inserted = await d
    .insert(schema.interestClaims)
    .values({ id, targetType, targetId, username })
    .onConflictDoNothing()
    .returning({ id: schema.interestClaims.id });
  if (inserted.length === 0) return "already";
  await track(env, "claim.noted", { target: claimTarget(targetType, targetId), detail: `claim ${id}` });
  await rearm(d, [{ id: `${TELL_JOB}:${id}`, kind: TELL_JOB, payload: { claimId: id }, runAt: Math.floor(Date.now() / 1000) }]);
  return "noted";
}

type Claim = typeof schema.interestClaims.$inferSelect;

/** Whether the claim's game still takes signups, read as anybody would see it. */
async function stillOpen(env: Env, claim: Claim): Promise<boolean> {
  const kind = claim.targetType === "campaign_forming" ? "campaign" : "game-day";
  return (await listingFor(env, kind, claim.targetId, ANONYMOUS))?.open ?? false;
}

export type ConfirmOutcome = "confirmed" | "closed" | "turned-away" | "not-signed-up";

/**
 * Make a claim a real Interested signup for `actor`, the way the site's own
 * button would: the game must still be taking signups, the door must not have
 * said no, and only a signup that lands confirms the claim. Otherwise the
 * claim stays as it was.
 */
async function confirm(env: Env, claim: Claim, actor: InteractionUser): Promise<ConfirmOutcome> {
  if (!(await stillOpen(env, claim))) return "closed";
  await rememberUser(env, actor);
  try {
    if ((await atTheDoor(env, actor.id)) === "declined") return "turned-away";
  } catch (error) {
    console.warn("interest: membership check failed; checking again later", actor.id, error);
    await checkLater(env, actor.id);
  }
  if (claim.targetType === "campaign_forming") {
    const outcome = await joinForming(env, claim.targetId, actor.id, "interested");
    if (outcome !== "interested" && outcome !== "unchanged") return "not-signed-up";
    if (outcome === "interested" && !(await isProvisional(env, actor.id))) {
      await rearm(db(env), [roleJob(actor.id, claim.targetId)]);
    }
  } else {
    const lock = env.SESSION_LOCK.get(env.SESSION_LOCK.idFromName(claim.targetId));
    await lock.takeSeat({ gameDayId: claim.targetId, actor, prefer: "interested" });
    const held = await db(env)
      .select({ state: schema.signups.state })
      .from(schema.signups)
      .where(
        and(
          eq(schema.signups.targetType, "game_day"),
          eq(schema.signups.targetId, claim.targetId),
          eq(schema.signups.userId, actor.id),
        ),
      )
      .get();
    if (!held || held.state === "out") return "not-signed-up";
  }
  await db(env)
    .update(schema.interestClaims)
    .set({ confirmedBy: actor.id, confirmedAt: Math.floor(Date.now() / 1000) })
    .where(eq(schema.interestClaims.id, claim.id));
  return "confirmed";
}

/**
 * Somebody just signed in: any names they left while signed out are theirs
 * now. Armed as a job, so the sign-in itself never waits on Discord.
 */
export async function confirmClaimsFor(env: Env, user: InteractionUser): Promise<boolean> {
  const username = normaliseUsername(user.username);
  if (!username) return false;
  const waiting = await db(env)
    .select({ id: schema.interestClaims.id })
    .from(schema.interestClaims)
    .where(and(eq(schema.interestClaims.username, username), isNull(schema.interestClaims.confirmedBy)))
    .get();
  if (!waiting) return false;
  await rearm(db(env), [
    { id: `${CONFIRM_JOB}:${user.id}`, kind: CONFIRM_JOB, payload: { userId: user.id }, runAt: Math.floor(Date.now() / 1000) },
  ]);
  return true;
}

/** The job: confirm every waiting claim under the signed-in person's username. */
export async function confirmClaimsNow(env: Env, userId: string): Promise<number> {
  const user = await db(env).select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
  const username = normaliseUsername(user?.username);
  if (!user || !username) return 0;
  const actor: InteractionUser = { id: userId, username: user.username!, global_name: user.globalName, avatar: user.avatar };
  const claims = await db(env)
    .select()
    .from(schema.interestClaims)
    .where(and(eq(schema.interestClaims.username, username), isNull(schema.interestClaims.confirmedBy)))
    .all();
  let confirmed = 0;
  for (const claim of claims) {
    try {
      const outcome = await confirm(env, claim, actor);
      console.log("interest: confirm on sign-in", claim.id, outcome);
      if (outcome === "confirmed") {
        confirmed++;
        await track(env, "claim.confirmed", { userId, target: claimTarget(claim.targetType, claim.targetId) });
      }
    } catch (error) {
      console.warn("interest: could not confirm claim on sign-in", claim.id, error);
    }
  }
  return confirmed;
}

/** Exactly that username, in the circle's server, if Discord will say. */
async function memberNamed(env: Env, username: string, circleId: string): Promise<InteractionUser | undefined> {
  try {
    const guildId = await requireGuildId(env, circleId);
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
  // Signed in already, as that name: they're an ordinary signup, nothing to flag.
  if (!claim || claim.confirmedBy) return;

  const name = escapeMarkdown(await targetName(env, claim.targetType, claim.targetId));
  const handle = `@${escapeMarkdown(claim.username)}`;
  const circleId =
    claim.targetType === "campaign_forming"
      ? await circleOfCampaign(env, claim.targetId)
      : await circleOfGameDay(env, claim.targetId);
  const member = await memberNamed(env, claim.username, circleId);
  const lines = [
    `Someone says they're **${handle}** on Discord and is Interested in **${name}**. They didn't finish signing in, so it isn't confirmed: no seat, no role.`,
    member
      ? `There is a ${handle} in the Kith server. If that's them, it becomes a real Interested signup when they sign in to Kith.`
      : `Nobody in the Kith server goes by ${handle}. It becomes a real Interested signup if ${handle} signs in to Kith.`,
  ];

  const runner = await runnerOf(env, claim.targetType === "campaign_forming" ? { campaignId: claim.targetId } : { gameDayId: claim.targetId });
  const recipients = new Set([runner, await adminUser(env, circleId)].filter((id): id is string => Boolean(id)));
  if (recipients.size === 0) console.warn("interest: nobody to tell about claim", claimId);
  for (const to of recipients) {
    const sent = await dmOnce(env, {
      to,
      circleId,
      targetId: `interest-claim:${claimId}`,
      label: `tell:${to}`,
      payload: { content: lines.join("\n\n"), components: [], allowed_mentions: { parse: [], roles: [] } },
    });
    console.log("interest: told", claimId, to, sent.outcome);
  }
}
