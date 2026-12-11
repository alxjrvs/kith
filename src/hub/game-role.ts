import { and, eq, inArray } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import { circleOf } from "../circles/index.ts";
import { SETTING_KEYS, getSetting, requireGuildId } from "../db/settings.ts";
import { throughGovernor } from "../discord/governor.ts";
import { addGuildMemberRole, asDiscordFailure, isMissingPermission } from "../discord/rest.ts";
import type { ArmedJob } from "../jobs/arm.ts";

/**
 * A campaign's Discord role, for somebody who signed up for it on the site.
 *
 * Jrvs, 2026-12-09: marking yourself In or Interested on a game should put you
 * in that game's corner of the Discord, with its role, and point you at its
 * scheduling channel. Somebody already in the server gets the role when they
 * sign up. Somebody who isn't waits at the door (server-door.ts) as before, and
 * gets it once they've been let in and have joined: an invite cannot carry a
 * role, so it is given when Kith sees them arrive.
 *
 * The role is given at those two moments only, never on a sweep or a repeat
 * click, so a GM who takes it off somebody is not overruled the next time Kith
 * looks. Nor does Kith take it away when somebody un-signs up: the role may
 * well have come from elsewhere (a GM holds every role), and Kith keeps no
 * record of which ones it gave. Taking it off is the GM's call, in Discord.
 */
export const ROLE_JOB = "server-request.role";

export function roleJob(userId: string, campaignId: string): ArmedJob {
  return {
    id: `${ROLE_JOB}:${userId}:${campaignId}`,
    kind: ROLE_JOB,
    payload: { userId, campaignId },
    runAt: Math.floor(Date.now() / 1000),
  };
}

export type RoleOutcome =
  | "given"
  /** The campaign has no role linked: nothing to give, and nothing wrong. */
  | "no-role-linked"
  /** The campaign names a role Discord doesn't have any more. */
  | "no-role"
  | "not-signed-up"
  | "not-in-server"
  | "no-permission";

export async function giveGameRole(env: Env, userId: string, campaignId: string): Promise<RoleOutcome> {
  const d = db(env);
  const campaign = await d
    .select({ roleId: schema.campaigns.discordRoleId, circleId: schema.campaigns.circleId })
    .from(schema.campaigns)
    .where(eq(schema.campaigns.id, campaignId))
    .get();
  if (!campaign?.roleId) return "no-role-linked";

  // They may have un-signed up between the click and this job.
  const signup = await d
    .select({ state: schema.signups.state })
    .from(schema.signups)
    .where(
      and(
        eq(schema.signups.targetType, "campaign_forming"),
        eq(schema.signups.targetId, campaignId),
        eq(schema.signups.userId, userId),
        inArray(schema.signups.state, ["in", "waitlisted", "interested"]),
      ),
    )
    .get();
  if (!signup) return "not-signed-up";

  const guildId = await requireGuildId(env, circleOf(campaign));
  const roleId = campaign.roleId;
  try {
    await throughGovernor(env, guildId, () => addGuildMemberRole(env, guildId, userId, roleId));
    return "given";
  } catch (error) {
    const failure = asDiscordFailure(error);
    // Not in the server yet: the door gives it when they arrive.
    if (failure?.code === 10007) return "not-in-server";
    // The role was deleted in Discord and the campaign still names it.
    if (failure?.code === 10011) {
      console.warn(`Kith can't give role ${roleId}: Discord has no such role. Relink the campaign's role.`);
      return "no-role";
    }
    // A missing permission won't fix itself on a retry. Say so in the log.
    if (isMissingPermission(error) || failure?.status === 403) {
      console.warn(
        `Kith can't give role ${roleId}: the bot needs Manage Roles, and its role above the game's role`,
      );
      return "no-permission";
    }
    throw error;
  }
}

/**
 * Where the site points somebody who signed up: the game's own scheduling
 * channel, as a Discord link on its circle's server. Null when the game has no
 * channel, or the circle has no server.
 */
export async function channelLink(
  env: Env,
  channelId: string | null | undefined,
  circleId: string,
): Promise<string | null> {
  if (!channelId) return null;
  const guildId = await getSetting<string>(env, SETTING_KEYS.guildId, circleId);
  return guildId ? `https://discord.com/channels/${guildId}/${channelId}` : null;
}
