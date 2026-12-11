import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Env } from "../env.ts";
import { db, schema } from "./index.ts";
import { FIRST_CIRCLE_ID } from "../circles/index.ts";

/**
 * The setting keys. Most are a circle's (`circle_settings`); see `getSetting`.
 * Kith adopts the Discord objects Hermuz created
 * rather than making a parallel set, so these ids arrive at cutover and are
 * read from here afterwards — never guessed, never hardcoded.
 */
export const SETTING_KEYS = {
  guildId: "discord.guild_id",
  /** Where anything not belonging to a campaign channel is posted. */
  schedulingChannelId: "discord.scheduling_channel_id",
  /**
   * The Staging copy of the scheduling channel: where a test campaign's or test
   * game's posts go instead (`src/projection/staging.ts`). Unset means a test
   * game has nowhere to post: its post jobs fail and retry until it is set, and
   * never fall back to the real channel.
   */
  stagingChannelId: "discord.staging_channel_id",
  /**
   * Where Kith asks an organiser to let somebody into the server: a post with
   * Let them in / Not this time buttons. Unset uses the Staging channel, which
   * only organisers can see.
   */
  approvalsChannelId: "discord.approvals_channel_id",
  /**
   * The Discord user id of whoever runs Kith. Admin asks go to a game's GM (or
   * a day's host) by DM; this person gets the ones that have nobody else, such
   * as a board game's suggestion box. Unset falls back to the approvals channel.
   */
  adminUserId: "discord.admin_user_id",
  /**
   * The channel an invite opens on. Unset uses the scheduling channel. The bot
   * needs Create Invite there.
   */
  inviteChannelId: "discord.invite_channel_id",
  /** IANA zone for recurrence and reminders. */
  timezone: "timezone",
  /**
   * How many sessions ahead the materialiser keeps in D1 and on Google. The
   * Discord horizon is separate and much shorter — two per campaign, because
   * scheduled events are capped per guild and treated as disposable.
   */
  horizonSessions: "horizon.sessions",
  /** How long before a game day's session its attendance post goes up, in days. */
  attendanceLeadDays: "attendance.lead_days",
  /**
   * The hour, on the guild's clock, a running campaign's day-of reminder goes up
   * in its own channel. Campaign sessions take no signups ahead of time: the
   * table is already the table, so the morning of is when it is asked.
   */
  dayOfHour: "attendance.day_of_hour",
  /**
   * The role that may administer. Read with the bot token against the guild
   * member endpoint — never from the user's own OAuth token, which is why the
   * console never asks for the `guilds` scope.
   */
  organiserRoleId: "discord.organiser_role_id",
  /** How long before a session starts Kith asks whether it still runs, in hours. */
  jeopardyLeadHours: "jeopardy.lead_hours",
  /** How many hours before a session each reminder goes out. Descending. */
  reminderStepsHours: "reminder.steps_hours",
  /** How long a date poll takes answers for, in hours. */
  pollWindowHours: "poll.window_hours",
  /**
   * How long before a game day starts its table settles, in hours.
   *
   * Long enough that whoever is running it can plan for the people who are
   * actually coming, short enough that somebody deciding on the day before is
   * not too late. Forty-eight is the compromise; the organiser can lock sooner
   * by hand, and nothing unlocks.
   */
  gameDayLockLeadHours: "gameday.lock_lead_hours",
  /**
   * The open push channel on the Kith calendar: its id, resource id, shared
   * token and expiry.
   *
   * One row because there is exactly one calendar. The token is the channel's
   * shared secret — it is what the webhook compares an incoming push against —
   * so it is stored here and appears in no log line.
   */
  googleWatch: "google.watch",
  /**
   * Google's own cursor into the Kith calendar.
   *
   * Absent means "list everything next time", which is the honest starting
   * state and also the recovery: Google expires these on its own schedule, and
   * a `410 Gone` clears this row rather than raising anything.
   */
  googleSyncToken: "google.sync_token",
} as const;

/** Used when the setting has not been written. Stated here, next to the key. */
export const SETTING_DEFAULTS = {
  [SETTING_KEYS.horizonSessions]: 4,
  [SETTING_KEYS.attendanceLeadDays]: 10,
  [SETTING_KEYS.dayOfHour]: 8,
  [SETTING_KEYS.jeopardyLeadHours]: 24,
  [SETTING_KEYS.reminderStepsHours]: [72, 24, 2],
  [SETTING_KEYS.pollWindowHours]: 72,
  [SETTING_KEYS.gameDayLockLeadHours]: 48,
  [SETTING_KEYS.timezone]: "Europe/London",
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS] | (string & {});

/**
 * Kith-wide keys: there is one Kith calendar, so its push channel and sync
 * cursor belong to no circle. Every other key is a circle's (phase 9), and the
 * server itself is the circle's `guild_id` column rather than a row.
 */
const GLOBAL_KEYS: ReadonlySet<string> = new Set([SETTING_KEYS.googleWatch, SETTING_KEYS.googleSyncToken]);
export const CIRCLE_KEYS: ReadonlySet<string> = new Set(
  Object.values(SETTING_KEYS).filter((key) => !GLOBAL_KEYS.has(key) && key !== SETTING_KEYS.guildId),
);

/** A Kith-wide key: the Kith calendar's push channel and sync cursor. */
export type GlobalSettingKey = typeof SETTING_KEYS.googleWatch | typeof SETTING_KEYS.googleSyncToken;

/**
 * Read one circle's setting. Every caller names the circle of the row it is
 * working on (`circleOf`), so a second circle's game never reads the first's
 * channels or clock. The Kith calendar's keys are `getGlobalSetting`'s.
 */
export async function getSetting<T>(env: Env, key: SettingKey, circleId: string): Promise<T | undefined> {
  if (GLOBAL_KEYS.has(key)) throw new Error(`${key} is Kith-wide: read it with getGlobalSetting`);
  const d = db(env);
  if (key === SETTING_KEYS.guildId) {
    const row = await d.select({ guildId: schema.circles.guildId }).from(schema.circles).where(eq(schema.circles.id, circleId)).get();
    return (row?.guildId ?? undefined) as T | undefined;
  }
  if (CIRCLE_KEYS.has(key)) {
    const row = await d
      .select({ value: schema.circleSettings.value, updatedAt: schema.circleSettings.updatedAt })
      .from(schema.circleSettings)
      .where(and(eq(schema.circleSettings.circleId, circleId), eq(schema.circleSettings.key, key)))
      .get();
    if (circleId !== FIRST_CIRCLE_ID) return row?.value as T | undefined;
    // Until p9/6 removes them, the first circle's keys may still have a row in
    // `settings`, and one written there after migration 0029 copied it (by the
    // Worker still live in the minute before this code) is the newer word.
    // Every write below removes that row, so it can only be newer that way.
    const legacy = await d.select().from(schema.settings).where(eq(schema.settings.key, key)).get();
    const newer = legacy && (!row || legacy.updatedAt > row.updatedAt) ? legacy : row;
    return newer?.value as T | undefined;
  }
  // A key that is neither (a smoke tally, an unknown key) still lives in
  // `settings`, as it did before circles.
  return getGlobalSetting<T>(env, key as GlobalSettingKey);
}

/** Read one of the Kith calendar's keys, which belong to no circle. */
export async function getGlobalSetting<T>(env: Env, key: GlobalSettingKey): Promise<T | undefined> {
  const row = await db(env).select().from(schema.settings).where(eq(schema.settings.key, key)).get();
  return row?.value as T | undefined;
}

/**
 * The statements that write one setting, for a caller with a batch of its own
 * (the console's `putSetting`, which writes its audit row in the same batch).
 * `null` takes the setting away.
 *
 * The admin is also the circle's owner until the console can name one on its
 * own, so writing it writes both, or neither.
 */
export function settingWrites(
  env: Env,
  key: SettingKey,
  value: unknown,
  circleId: string,
): [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] {
  if (GLOBAL_KEYS.has(key)) throw new Error(`${key} is Kith-wide: write it with setGlobalSetting`);
  const d = db(env);
  const cleared = value === null || value === undefined;
  if (key === SETTING_KEYS.guildId) {
    return [circleColumn(env, circleId, { guildId: cleared ? null : String(value) })];
  }
  if (CIRCLE_KEYS.has(key)) {
    const write = cleared
      ? d
          .delete(schema.circleSettings)
          .where(and(eq(schema.circleSettings.circleId, circleId), eq(schema.circleSettings.key, key)))
      : d
          .insert(schema.circleSettings)
          .values({ circleId, key, value })
          .onConflictDoUpdate({
            target: [schema.circleSettings.circleId, schema.circleSettings.key],
            set: { value, updatedAt: sql`(unixepoch())` },
          });
    // The first circle's old global row, if any, goes with every write: from
    // here on the circle's row is the only word (see `getSetting`).
    const legacy =
      circleId === FIRST_CIRCLE_ID ? [d.delete(schema.settings).where(eq(schema.settings.key, key))] : [];
    if (key !== SETTING_KEYS.adminUserId) return [write, ...legacy];
    // The circle row first: a first circle that has gone missing comes back
    // before its setting row needs it.
    return [circleColumn(env, circleId, { ownerUserId: cleared ? null : String(value) }), write, ...legacy];
  }
  return globalWrite(env, key as GlobalSettingKey, cleared ? null : value);
}

function globalWrite(env: Env, key: GlobalSettingKey, value: unknown): [BatchItem<"sqlite">] {
  const d = db(env);
  return [
    value === null || value === undefined
      ? d.delete(schema.settings).where(eq(schema.settings.key, key))
      : d
          .insert(schema.settings)
          .values({ key, value })
          .onConflictDoUpdate({
            target: schema.settings.key,
            set: { value, updatedAt: sql`(unixepoch())` },
          }),
  ];
}

/**
 * One column on a circle. For the first circle it is an upsert, not an
 * update: a database whose first circle was removed by hand gets it back
 * rather than a write that quietly changes nothing.
 */
function circleColumn(env: Env, circleId: string, column: { guildId?: string | null; ownerUserId?: string | null }) {
  const d = db(env);
  if (circleId !== FIRST_CIRCLE_ID) {
    return d
      .update(schema.circles)
      .set({ ...column, updatedAt: sql`(unixepoch())` })
      .where(eq(schema.circles.id, circleId));
  }
  return d
    .insert(schema.circles)
    .values({ id: FIRST_CIRCLE_ID, name: "Kith.town", slug: "kith", ...column })
    .onConflictDoUpdate({ target: schema.circles.id, set: { ...column, updatedAt: sql`(unixepoch())` } });
}

export async function setSetting(env: Env, key: SettingKey, value: unknown, circleId: string): Promise<void> {
  await db(env).batch(settingWrites(env, key, value, circleId));
}

export async function setGlobalSetting(env: Env, key: GlobalSettingKey, value: unknown): Promise<void> {
  await db(env).batch(globalWrite(env, key, value));
}

export async function clearGlobalSetting(env: Env, key: GlobalSettingKey): Promise<void> {
  await db(env).batch(globalWrite(env, key, null));
}

/**
 * Take a setting away, as opposed to writing an empty one.
 *
 * `value` is NOT NULL, so "no value" is an absent row rather than a null in
 * one — and absent is what every reader already treats as "not set".
 */
export async function clearSetting(env: Env, key: SettingKey, circleId: string): Promise<void> {
  await db(env).batch(settingWrites(env, key, null, circleId));
}

/** Reads a circle's server, or says plainly that it has not been connected yet. */
export async function requireGuildId(env: Env, circleId: string): Promise<string> {
  const guildId = await getSetting<string>(env, SETTING_KEYS.guildId, circleId);
  if (!guildId) throw new Error(`circle ${circleId}: setting ${SETTING_KEYS.guildId} is not seeded — run the cutover`);
  return guildId;
}

/** A setting with its default, for the keys that have one. */
export async function settingOr<T>(
  env: Env,
  key: SettingKey,
  fallback: T,
  circleId: string,
): Promise<T> {
  return (await getSetting<T>(env, key, circleId)) ?? fallback;
}
