import { eq } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";

/**
 * Circles: one Discord server's space each (`schema.circles`).
 *
 * Phase 9 makes every owned row name its circle. Until a second circle exists
 * everything is the first one, made by migration 0027 from the settings that
 * already described the group Kith was built for.
 */
export type Circle = typeof schema.circles.$inferSelect;

export { FIRST_CIRCLE_ID } from "../db/schema.ts";

export function circleById(env: Env, id: string): Promise<Circle | undefined> {
  return db(env).select().from(schema.circles).where(eq(schema.circles.id, id)).get();
}

/**
 * The circle a Discord server belongs to, for anything that arrives from
 * Discord carrying only a guild id: an interaction, a member joining. A server
 * Kith has no circle for answers undefined, never the first circle.
 */
export function circleOfGuild(env: Env, guildId: string): Promise<Circle | undefined> {
  return db(env).select().from(schema.circles).where(eq(schema.circles.guildId, guildId)).get();
}

/**
 * The circle a new date poll belongs to: its campaign's, or else its game's.
 * Undefined when it has neither, which leaves the insert's own default.
 */
export async function circleForPoll(
  env: Env,
  campaignId: string | undefined,
  gameId: string | undefined,
): Promise<string | undefined> {
  if (campaignId) {
    const row = await db(env)
      .select({ circleId: schema.campaigns.circleId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId))
      .get();
    if (row?.circleId) return row.circleId;
  }
  if (gameId) {
    const row = await db(env)
      .select({ circleId: schema.games.circleId })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .get();
    if (row?.circleId) return row.circleId;
  }
  return undefined;
}
