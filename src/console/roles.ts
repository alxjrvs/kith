import type { Env } from "../env.ts";
import { SETTING_KEYS, getSetting } from "../db/settings.ts";
import { throughGovernor } from "../discord/governor.ts";
import { getGuildMember, isUnknownMember } from "../discord/rest.ts";

/**
 * The organiser role, read from Discord with the **bot** token. One of the ways
 * `canAct` (src/hub/visibility.ts) lets somebody run a circle, beside the owner
 * and organisers Kith keeps itself.
 *
 * This is the other half of "Discord is the only identity system", and the half
 * that is easy to get wrong. The console's OAuth scope is `identify`, so the
 * user's own token can say who they are and nothing else. Roles come from the
 * guild member endpoint, asked as the bot — which means a user cannot mint
 * themselves a permission by tampering with anything they hold, because they
 * hold nothing that is consulted.
 *
 * It is also why nothing is cached. A role removed in Discord is a permission
 * gone on the next request, not on the next login.
 */
export class NotConfigured extends Error {
  constructor(key: string) {
    super(`setting ${key} is not seeded and the circle has no owner or organisers — nobody can administer until one is`);
    this.name = "NotConfigured";
  }
}

/**
 * Whether somebody holds a circle's organiser role in its server, asked as the
 * bot. Undefined when the circle names no role, or has no server: the role
 * grants nobody then, and `canAct` decides from what Kith stores. A member
 * who is not in the server does not hold it.
 */
export async function holdsOrganiserRole(env: Env, circleId: string, userId: string): Promise<boolean | undefined> {
  const roleId = await getSetting<string>(env, SETTING_KEYS.organiserRoleId, circleId);
  const guildId = await getSetting<string>(env, SETTING_KEYS.guildId, circleId);
  if (!roleId || !guildId) return undefined;

  try {
    const member = await throughGovernor(env, guildId, () =>
      getGuildMember(env, guildId, userId),
    );
    return member.roles.includes(roleId);
  } catch (error) {
    // Not in the guild is an answer, not a failure: they are not an organiser.
    if (isUnknownMember(error)) return false;
    throw error;
  }
}
