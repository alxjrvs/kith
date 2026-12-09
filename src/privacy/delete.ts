import { eq, or } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";

/**
 * Everything Kith holds that is keyed to one Discord id, in one place.
 *
 * Discord's developer terms require a delete-my-data path, and the only way to
 * keep one honest is for every phase that adds a user-keyed table to add its
 * delete here — and to have it counted on the receipt, so the person reading it
 * learns what was actually held. Signups, poll responses and campaign
 * membership each join as they land.
 */
export interface DeletionReceipt {
  discordId: string;
  /** Rows removed, per table. Zero everywhere means Kith held nothing. */
  removed: Record<string, number>;
  deletedAt: string;
}

export async function deleteUserData(env: Env, discordId: string): Promise<DeletionReceipt> {
  const d = db(env);

  // All of these would cascade off the user row anyway, but a receipt that says
  // only "users (1)" is a receipt that does not tell someone what they just
  // erased. Deleting them here first is what makes the counts truthful.
  const attendance = await d
    .delete(schema.attendance)
    .where(eq(schema.attendance.userId, discordId))
    .returning({ sessionId: schema.attendance.sessionId });

  const campaignMembers = await d
    .delete(schema.campaignMembers)
    .where(eq(schema.campaignMembers.userId, discordId))
    .returning({ campaignId: schema.campaignMembers.campaignId });

  const signups = await d
    .delete(schema.signups)
    .where(eq(schema.signups.userId, discordId))
    .returning({ targetId: schema.signups.targetId });

  // A recap is somebody's own words about an evening, not a fact about the
  // campaign the way an `audit_log` row is — so forgetting the person removes
  // it rather than anonymising it, and the receipt says how many.
  const logs = await d
    .delete(schema.sessionLogs)
    .where(eq(schema.sessionLogs.author, discordId))
    .returning({ id: schema.sessionLogs.id });

  // Their stop sign presses, and the suggestions they put their name to. An
  // anonymous suggestion was never theirs on record, so there is nothing of
  // theirs in it to find, and it stays.
  const stopSigns = await d
    .delete(schema.stopSigns)
    .where(eq(schema.stopSigns.userId, discordId))
    .returning({ id: schema.stopSigns.id });
  const suggestions = await d
    .delete(schema.suggestions)
    .where(eq(schema.suggestions.authorUserId, discordId))
    .returning({ id: schema.suggestions.id });

  // Interested-by-username claims: theirs if they confirmed them, or if they
  // carry the username they have now. Unconfirmed ones under that name go
  // too, since a name is all they are. (One left under a name they've since
  // changed can't be told from anybody else's.)
  const user = await d.select({ username: schema.users.username }).from(schema.users).where(eq(schema.users.discordId, discordId)).get();
  const claims = await d
    .delete(schema.interestClaims)
    .where(
      user?.username
        ? or(eq(schema.interestClaims.confirmedBy, discordId), eq(schema.interestClaims.username, user.username.toLowerCase()))
        : eq(schema.interestClaims.confirmedBy, discordId),
    )
    .returning({ id: schema.interestClaims.id });

  // Their steps on the way in (signed in, signed up, let in, ...).
  const funnel = await d
    .delete(schema.funnelEvents)
    .where(eq(schema.funnelEvents.userId, discordId))
    .returning({ id: schema.funnelEvents.id });

  // The most sensitive thing Kith holds about anybody, and the one whose
  // deletion has an effect outside Kith: the pair stops working immediately and
  // the console stops recognising them.
  const tokens = await d
    .delete(schema.discordTokens)
    .where(eq(schema.discordTokens.userId, discordId))
    .returning({ userId: schema.discordTokens.userId });

  const users = await d
    .delete(schema.users)
    .where(eq(schema.users.discordId, discordId))
    .returning({ discordId: schema.users.discordId });

  // `audit_log` is deliberately absent. Its actor is `set null` on delete, so
  // the person is forgotten while the fact that a campaign was concluded is not
  // — erasing the entry would erase somebody else's history, not only theirs.
  return {
    discordId,
    removed: {
      users: users.length,
      attendance: attendance.length,
      campaign_members: campaignMembers.length,
      signups: signups.length,
      session_logs: logs.length,
      stop_signs: stopSigns.length,
      suggestions: suggestions.length,
      interest_claims: claims.length,
      funnel_events: funnel.length,
      discord_tokens: tokens.length,
    },
    deletedAt: new Date().toISOString(),
  };
}

export function describeReceipt(receipt: DeletionReceipt): string {
  const rows = Object.values(receipt.removed).reduce((total, n) => total + n, 0);
  if (rows === 0) {
    return "Kith held no data for you — nothing to delete. Your Discord account is untouched.";
  }
  const tables = Object.entries(receipt.removed)
    .filter(([, n]) => n > 0)
    .map(([table, n]) => `${table} (${n})`)
    .join(", ");
  return `Deleted: ${tables}. Anything Kith learns about you from here on starts from nothing.`;
}
