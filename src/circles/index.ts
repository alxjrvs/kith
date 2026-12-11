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

/** The group Kith was built for. Its id is fixed so code and migrations can name it. */
export const FIRST_CIRCLE_ID = "kith";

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
