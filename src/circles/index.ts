import { eq } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import { FIRST_CIRCLE_ID } from "../db/schema.ts";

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
 * The circle a new date poll belongs to: its campaign's, or else the circle of
 * the session it moves (through that session's campaign or game day), or else
 * its game's, or else the first circle, as the insert's own default would
 * have said.
 */
export async function circleForPoll(
  env: Env,
  campaignId: string | undefined,
  gameId: string | undefined,
  targetSessionId?: string,
): Promise<string> {
  if (campaignId) {
    const row = await db(env)
      .select({ circleId: schema.campaigns.circleId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId))
      .get();
    if (row?.circleId) return row.circleId;
  }
  if (targetSessionId) {
    const circle = await sessionCircleOrNone(env, targetSessionId);
    if (circle) return circle;
  }
  if (gameId) {
    const row = await db(env)
      .select({ circleId: schema.games.circleId })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .get();
    if (row?.circleId) return row.circleId;
  }
  return FIRST_CIRCLE_ID;
}

/**
 * The circle a row belongs to. `circle_id` is still nullable (a raw SQL
 * insert gets none until p9/6 takes the insert default off and backfills), and
 * a row without one is the first circle's, as migration 0028 said of every row
 * it found.
 */
export function circleOf(row: { circleId: string | null }): string {
  return row.circleId ?? FIRST_CIRCLE_ID;
}

/** The circle a campaign belongs to, by id. A campaign that is gone is the first circle's. */
export async function circleOfCampaign(env: Env, campaignId: string): Promise<string> {
  const row = await db(env)
    .select({ circleId: schema.campaigns.circleId })
    .from(schema.campaigns)
    .where(eq(schema.campaigns.id, campaignId))
    .get();
  return row ? circleOf(row) : FIRST_CIRCLE_ID;
}

/** The circle a game day belongs to, by id. A day that is gone is the first circle's. */
export async function circleOfGameDay(env: Env, gameDayId: string): Promise<string> {
  const row = await db(env)
    .select({ circleId: schema.gameDays.circleId })
    .from(schema.gameDays)
    .where(eq(schema.gameDays.id, gameDayId))
    .get();
  return row ? circleOf(row) : FIRST_CIRCLE_ID;
}

/**
 * The circle a Kith-wide view reads its settings from, where there is no row
 * to name one: the organiser console, the site's agenda and the ICS feed's
 * clock, and the server door (whose requests name no circle yet). The first
 * circle, until the dashboard (phase 11) puts a circle in the console's
 * address, a viewer gets a zone of their own, and p9/6 gives each door request
 * its game's circle.
 */
export const HOME_CIRCLE: string = FIRST_CIRCLE_ID;

/** The circle a session belongs to, through its campaign or its game day. */
export async function circleOfSession(env: Env, sessionId: string): Promise<string> {
  return (await sessionCircleOrNone(env, sessionId)) ?? FIRST_CIRCLE_ID;
}

async function sessionCircleOrNone(env: Env, sessionId: string): Promise<string | undefined> {
  const row = await db(env)
    .select({ campaign: schema.campaigns.circleId, day: schema.gameDays.circleId })
    .from(schema.sessions)
    .leftJoin(schema.campaigns, eq(schema.sessions.campaignId, schema.campaigns.id))
    .leftJoin(schema.gameDays, eq(schema.sessions.gameDayId, schema.gameDays.id))
    .where(eq(schema.sessions.id, sessionId))
    .get();
  return row?.campaign ?? row?.day ?? undefined;
}

/** The campaign a session belongs to, or null for a game day's or a gone one. */
export async function campaignOfSession(env: Env, sessionId: string): Promise<string | null> {
  const row = await db(env)
    .select({ campaignId: schema.sessions.campaignId })
    .from(schema.sessions)
    .where(eq(schema.sessions.id, sessionId))
    .get();
  return row?.campaignId ?? null;
}
