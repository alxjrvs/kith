import { resetSettings } from "./reset-settings.ts";
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, schema } from "../src/db/index.ts";
import {
  SETTING_KEYS,
  clearSetting,
  getGlobalSetting,
  getSetting,
  requireGuildId,
  setGlobalSetting,
  setSetting,
} from "../src/db/settings.ts";
import { putSetting } from "../src/console/settings.ts";
import { FIRST_CIRCLE_ID, circleById, circleForPoll, circleOfGuild, circleOfSession } from "../src/circles/index.ts";
import { loadProjectionTarget, targetCircle } from "../src/projection/target.ts";
import { channelOf } from "../src/attendance/thread.ts";
import { openPoll } from "../src/polls/open.ts";

/**
 * Circles, phase 9's foundation. The first circle is made by migration 0027
 * from the settings that already named the group's server and admin, so the
 * backfill is tested by running that statement again against seeded settings.
 */
const backfill = (() => {
  const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0027_"));
  const statement = migration?.queries.find((q) => q.includes("INSERT INTO `circles`"));
  if (!statement) throw new Error("migration 0027 has no circles backfill");
  return statement;
})();

/** A row in the global `settings` table, where these keys lived before 0029. */
async function seedLegacy(key: string, value: string) {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(key, JSON.stringify(value)).run();
}

/**
 * Run the migration's statement again, as an upsert: the first circle can't be
 * deleted once a campaign or game points at it, so it is overwritten in place.
 */
async function rerunBackfill() {
  const upsert = `${backfill.trim().replace(/;$/, "")}
    ON CONFLICT(id) DO UPDATE SET owner_user_id = excluded.owner_user_id, guild_id = excluded.guild_id`;
  await env.DB.prepare(upsert).run();
}

describe("the first circle", () => {
  beforeEach(async () => {
    await resetSettings();
    await rerunBackfill();
  });

  it("exists after the migrations, with no server yet on an empty database", async () => {
    const circle = await circleById(env, FIRST_CIRCLE_ID);
    expect(circle).toMatchObject({ id: "kith", slug: "kith", name: "Kith.town" });
    expect(circle?.guildId).toBeNull();
    expect(circle?.ownerUserId).toBeNull();
  });

  it("takes its server and owner from the settings that named them", async () => {
    await seedLegacy("discord.guild_id", "guild-1");
    await seedLegacy("discord.admin_user_id", "user-admin");
    await rerunBackfill();

    expect(await circleById(env, FIRST_CIRCLE_ID)).toMatchObject({ guildId: "guild-1", ownerUserId: "user-admin" });
  });

  it("is still made when only the server is known", async () => {
    await seedLegacy("discord.guild_id", "guild-1");
    await rerunBackfill();

    const circle = await circleById(env, FIRST_CIRCLE_ID);
    expect(circle).toMatchObject({ guildId: "guild-1" });
    expect(circle?.ownerUserId).toBeNull();
  });
});

describe("the first circle follows the settings it was made from", () => {
  beforeEach(async () => {
    await resetSettings();
    await rerunBackfill();
  });

  it("takes a server seeded after the migration, as a fresh cutover does", async () => {
    await setSetting(env, SETTING_KEYS.guildId, "guild-late", FIRST_CIRCLE_ID);
    expect((await circleOfGuild(env, "guild-late"))?.id).toBe(FIRST_CIRCLE_ID);
  });

  it("changes owner when the admin is changed in Settings, and loses it when cleared", async () => {
    await setSetting(env, SETTING_KEYS.adminUserId, "user-a", FIRST_CIRCLE_ID);
    await setSetting(env, SETTING_KEYS.adminUserId, "user-b", FIRST_CIRCLE_ID);
    expect((await circleById(env, FIRST_CIRCLE_ID))?.ownerUserId).toBe("user-b");

    await clearSetting(env, SETTING_KEYS.adminUserId, FIRST_CIRCLE_ID);
    expect((await circleById(env, FIRST_CIRCLE_ID))?.ownerUserId).toBeNull();
  });

  it("changes owner when an organiser edits the admin on the Settings page", async () => {
    await db(env).insert(schema.users).values({ discordId: "user-organiser", feedToken: "feed-organiser" }).onConflictDoNothing();
    await putSetting(env, SETTING_KEYS.adminUserId, "user-c", "user-organiser");
    expect((await circleById(env, FIRST_CIRCLE_ID))?.ownerUserId).toBe("user-c");
  });

  it("writes neither the setting nor the circle when the circle refuses the server", async () => {
    await db(env).insert(schema.circles).values({ id: "taken", name: "Taken", slug: "taken", guildId: "guild-taken" });
    try {
      await expect(setSetting(env, SETTING_KEYS.guildId, "guild-taken", FIRST_CIRCLE_ID)).rejects.toThrow();
      expect(
        await db(env).select().from(schema.settings).where(eq(schema.settings.key, SETTING_KEYS.guildId)).get(),
      ).toBeUndefined();
    } finally {
      await db(env).delete(schema.circles).where(eq(schema.circles.id, "taken"));
    }
  });

  it("brings the first circle back if it has gone missing", async () => {
    await db(env).delete(schema.circles).where(eq(schema.circles.id, FIRST_CIRCLE_ID));
    await setSetting(env, SETTING_KEYS.guildId, "guild-back", FIRST_CIRCLE_ID);
    expect((await circleOfGuild(env, "guild-back"))?.id).toBe(FIRST_CIRCLE_ID);
  });

  it("leaves the circle alone for every other key", async () => {
    await setSetting(env, SETTING_KEYS.timezone, "Europe/London", FIRST_CIRCLE_ID);
    const circle = await circleById(env, FIRST_CIRCLE_ID);
    expect(circle?.guildId).toBeNull();
    expect(circle?.ownerUserId).toBeNull();
  });
});

describe("circleOfGuild", () => {
  beforeEach(async () => {
    await db(env).update(schema.circles).set({ guildId: "guild-1" }).where(eq(schema.circles.id, FIRST_CIRCLE_ID));
  });

  it("finds the circle a server belongs to", async () => {
    expect((await circleOfGuild(env, "guild-1"))?.id).toBe(FIRST_CIRCLE_ID);
  });

  it("answers undefined for a server Kith has no circle for, never the first circle", async () => {
    expect(await circleOfGuild(env, "guild-elsewhere")).toBeUndefined();
  });

  it("refuses a second circle on the same server", async () => {
    await expect(
      db(env).insert(schema.circles).values({ id: "second", name: "Second", slug: "second", guildId: "guild-1" }),
    ).rejects.toThrow();
  });
});

describe("a date poll's circle", () => {
  beforeEach(async () => {
    await db(env).insert(schema.circles).values({ id: "second", name: "Second", slug: "second" }).onConflictDoNothing();
  });

  it("is its campaign's circle, then its game's, then the first", async () => {
    await db(env).insert(schema.games).values({ id: "g-second", name: "Game", circleId: "second" });
    await db(env)
      .insert(schema.campaigns)
      .values({ id: "c-second", name: "Campaign", kind: "run", circleId: "second" });

    expect(await circleForPoll(env, "c-second", undefined)).toBe("second");
    expect(await circleForPoll(env, undefined, "g-second")).toBe("second");
    expect(await circleForPoll(env, "c-missing", "g-second")).toBe("second");
    expect(await circleForPoll(env, undefined, undefined)).toBe(FIRST_CIRCLE_ID);
  });

  it("is the circle of the session it moves, when it names no campaign", async () => {
    await db(env)
      .insert(schema.campaigns)
      .values({ id: "c-moved", name: "Campaign", kind: "run", circleId: "second" })
      .onConflictDoNothing();
    await db(env)
      .insert(schema.sessions)
      .values({ id: "s-moved", kind: "campaign_session", campaignId: "c-moved", startsAt: 2_000_000_000, endsAt: 2_000_003_600 })
      .onConflictDoNothing();
    expect(await circleForPoll(env, undefined, undefined, "s-moved")).toBe("second");
    expect(await circleForPoll(env, undefined, undefined, "s-missing")).toBe(FIRST_CIRCLE_ID);
  });

  it("is written on the poll when one is opened", async () => {
    await db(env).insert(schema.games).values({ id: "g-open", name: "Game", circleId: "second" }).onConflictDoNothing();
    const result = await openPoll(env, {
      actor: { id: "opener", username: "opener", global_name: null },
      gameId: "g-open",
      gameDayKind: "single",
      channelId: "chan",
      dates: [{ startsAt: 2_000_000_000, endsAt: 2_000_010_000, source: "a day" }],
      now: new Date("2026-12-11T00:00:00Z"),
    });
    expect(result.ok).toBe(true);
    const poll = await db(env).select().from(schema.datePolls).where(eq(schema.datePolls.gameId, "g-open")).get();
    expect(poll?.circleId).toBe("second");
  });
});

describe("a row reads its own circle's settings", () => {
  const ROW = 2_000_000_000;

  beforeEach(async () => {
    await resetSettings();
    for (const table of ["sessions", "campaigns"]) await env.DB.prepare(`DELETE FROM ${table}`).run();
    await db(env)
      .insert(schema.circles)
      .values({ id: "second", name: "Second", slug: "second" })
      .onConflictDoNothing();
    await setSetting(env, SETTING_KEYS.guildId, "g-first", FIRST_CIRCLE_ID);
    await setSetting(env, SETTING_KEYS.guildId, "g-second", "second");
    await setSetting(env, SETTING_KEYS.schedulingChannelId, "first-scheduling", FIRST_CIRCLE_ID);
    await setSetting(env, SETTING_KEYS.schedulingChannelId, "second-scheduling", "second");
    await db(env).insert(schema.campaigns).values({ id: "c-two", name: "Two", kind: "run", circleId: "second" });
    await db(env).insert(schema.sessions).values({
      id: "s-two",
      kind: "campaign_session",
      campaignId: "c-two",
      startsAt: ROW,
      endsAt: ROW + 3600,
    });
  });

  it("posts a second circle's session to its own scheduling channel, on its own server", async () => {
    const target = (await loadProjectionTarget(env, "s-two"))!;
    expect(targetCircle(target)).toBe("second");
    expect(await channelOf(env, target)).toBe("second-scheduling");
    expect(await requireGuildId(env, targetCircle(target))).toBe("g-second");
    expect(await circleOfSession(env, "s-two")).toBe("second");
  });

  it("counts a row that names no circle yet as the first circle's", async () => {
    // A raw SQL insert, as `seed-sql` makes: no circle until p9/6.
    await env.DB.prepare("INSERT INTO campaigns (id, name, kind) VALUES ('c-none', 'None', 'run')").run();
    await db(env).insert(schema.sessions).values({
      id: "s-none",
      kind: "campaign_session",
      campaignId: "c-none",
      startsAt: ROW,
      endsAt: ROW + 3600,
    });
    const target = (await loadProjectionTarget(env, "s-none"))!;
    expect(target.campaign?.circleId).toBeNull();
    expect(targetCircle(target)).toBe(FIRST_CIRCLE_ID);
    expect(await channelOf(env, target)).toBe("first-scheduling");
  });

  it("keeps the Kith calendar's keys out of any circle", async () => {
    await expect(getSetting(env, SETTING_KEYS.googleSyncToken, FIRST_CIRCLE_ID)).rejects.toThrow(/Kith-wide/);
    await expect(setSetting(env, SETTING_KEYS.googleSyncToken, "t", FIRST_CIRCLE_ID)).rejects.toThrow(/Kith-wide/);
    await setGlobalSetting(env, SETTING_KEYS.googleSyncToken, "token-1");
    expect(await getGlobalSetting(env, SETTING_KEYS.googleSyncToken)).toBe("token-1");
    await setGlobalSetting(env, SETTING_KEYS.googleSyncToken, null);
  });
});
