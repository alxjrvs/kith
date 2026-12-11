import type { Env } from "../env.ts";
import { adminUser, dmOnce } from "../discord/admin-dm.ts";
import { SETTING_KEYS, getSetting, requireGuildId } from "../db/settings.ts";
import { FIRST_CIRCLE_ID, circleOfCampaign } from "../circles/index.ts";
import { throughGovernor } from "../discord/governor.ts";
import { postMessage } from "../discord/rest.ts";
import { claim, record, release } from "../projection/publications.ts";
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
 * so the admin in Settings is DMed about it, once a day: per campaign for a
 * deleted role, once for the whole server for a missing permission. Closed
 * DMs fall back to the approvals channel. (Not in the server yet, un-signed up
 * since, or a campaign with no role linked is none of these.)
 */
export async function roleOutcome(env: Env, userId: string, campaignId: string, outcome: RoleOutcome): Promise<void> {
  if (outcome === "given") {
    await track(env, "role.given", { userId, target: campaignTarget(campaignId) });
    return;
  }
  const words = WORDS[outcome];
  if (!words) return;
  await track(env, "role.failed", { userId, target: campaignTarget(campaignId), detail: outcome });
  const day = new Date().toISOString().slice(0, 10);
  const label = `${outcome}:${day}`;
  const payload = {
    content:
      outcome === "no-permission"
        ? `${words}\n\nThe console's Sign-ups panel lists everybody it affected.`
        : `${words}\n\nCampaign: \`${campaignId}\`. The console's Sign-ups panel lists everybody it affected.`,
    components: [],
    allowed_mentions: { parse: [], roles: [] },
  };
  try {
    const circleId = await circleOfCampaign(env, campaignId);
    // A missing permission is the server's, so it is said once a day per circle.
    // The first circle keeps the key it had before there were others.
    const server = circleId === FIRST_CIRCLE_ID ? "alert:role:server" : `alert:role:server:${circleId}`;
    const targetId = outcome === "no-permission" ? server : `alert:role:${campaignId}`;
    const admin = await adminUser(env, circleId);
    const sent = admin
      ? await dmOnce(env, { to: admin, targetId, label, payload, circleId })
      : { outcome: "closed" as const };
    if (sent.outcome !== "closed") return;
    // Nobody to DM, or their DMs are closed: the approvals channel, once.
    const channelId =
      (await getSetting<string>(env, SETTING_KEYS.approvalsChannelId, circleId)) ??
      (await getSetting<string>(env, SETTING_KEYS.stagingChannelId, circleId));
    if (!channelId) return;
    const ref = { surface: "discord", kind: "message", targetId, label: `${label}:channel` } as const;
    const { mine } = await claim(env, ref, channelId);
    if (!mine) return;
    try {
      const guildId = await requireGuildId(env, circleId);
      const id = (await throughGovernor(env, guildId, () => postMessage(env, channelId, payload))).id;
      await record(env, ref, id);
    } catch (error) {
      await release(env, ref);
      throw error;
    }
  } catch (error) {
    console.warn("role alert failed", error);
  }
}
