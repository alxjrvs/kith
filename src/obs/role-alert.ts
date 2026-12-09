import type { Env } from "../env.ts";
import { adminUser, dmOnce } from "../discord/admin-dm.ts";
import type { RoleOutcome } from "../hub/game-role.ts";
import { campaignTarget, track } from "./funnel.ts";

const WORDS: Partial<Record<RoleOutcome, string>> = {
  "no-permission":
    "Kith couldn't give a game's Discord role: the bot needs Manage Roles, and its own role above the game's role in Server Settings > Roles.",
  "no-role": "Kith couldn't give a game's Discord role: Discord has no such role. Relink the campaign's role in the console.",
};

/**
 * What became of a game role Kith set out to give. Given is a step on the way
 * in; a broken permission or a deleted role is a failure nobody would notice,
 * so the admin in Settings is DMed about it, once a day per campaign.
 * (Not in the server yet, or un-signed up since, is neither.)
 */
export async function roleOutcome(env: Env, userId: string, campaignId: string, outcome: RoleOutcome): Promise<void> {
  if (outcome === "given") {
    await track(env, "role.given", { userId, target: campaignTarget(campaignId) });
    return;
  }
  const words = WORDS[outcome];
  if (!words) return;
  await track(env, "role.failed", { userId, target: campaignTarget(campaignId), detail: outcome });
  const admin = await adminUser(env);
  if (!admin) return;
  const day = new Date().toISOString().slice(0, 10);
  try {
    await dmOnce(env, {
      to: admin,
      targetId: `alert:role:${campaignId}`,
      label: `${outcome}:${day}`,
      payload: {
        content: `${words}\n\nCampaign: \`${campaignId}\`. The console's Sign-ups panel lists everybody it affected.`,
        components: [],
        allowed_mentions: { parse: [], roles: [] },
      },
    });
  } catch (error) {
    console.warn("role alert DM failed", error);
  }
}
