import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, schema } from "../src/db/index.ts";
import { SETTING_KEYS, clearSetting, setSetting } from "../src/db/settings.ts";
import { putSetting } from "../src/console/settings.ts";
import { FIRST_CIRCLE_ID, circleById, circleOfGuild } from "../src/circles/index.ts";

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

async function rerunBackfill() {
  await db(env).delete(schema.circles).where(eq(schema.circles.id, FIRST_CIRCLE_ID));
  await env.DB.prepare(backfill).run();
}

describe("the first circle", () => {
  beforeEach(async () => {
    await db(env).delete(schema.settings);
    await rerunBackfill();
  });

  it("exists after the migrations, with no server yet on an empty database", async () => {
    const circle = await circleById(env, FIRST_CIRCLE_ID);
    expect(circle).toMatchObject({ id: "kith", slug: "kith", name: "Kith.town" });
    expect(circle?.guildId).toBeNull();
    expect(circle?.ownerUserId).toBeNull();
  });

  it("takes its server and owner from the settings that named them", async () => {
    await setSetting(env, SETTING_KEYS.guildId, "guild-1");
    await setSetting(env, SETTING_KEYS.adminUserId, "user-admin");
    await rerunBackfill();

    expect(await circleById(env, FIRST_CIRCLE_ID)).toMatchObject({ guildId: "guild-1", ownerUserId: "user-admin" });
  });

  it("is still made when only the server is known", async () => {
    await setSetting(env, SETTING_KEYS.guildId, "guild-1");
    await rerunBackfill();

    const circle = await circleById(env, FIRST_CIRCLE_ID);
    expect(circle).toMatchObject({ guildId: "guild-1" });
    expect(circle?.ownerUserId).toBeNull();
  });
});

describe("the first circle follows the settings it was made from", () => {
  beforeEach(async () => {
    await db(env).delete(schema.settings);
    await rerunBackfill();
  });

  it("takes a server seeded after the migration, as a fresh cutover does", async () => {
    await setSetting(env, SETTING_KEYS.guildId, "guild-late");
    expect((await circleOfGuild(env, "guild-late"))?.id).toBe(FIRST_CIRCLE_ID);
  });

  it("changes owner when the admin is changed in Settings, and loses it when cleared", async () => {
    await setSetting(env, SETTING_KEYS.adminUserId, "user-a");
    await setSetting(env, SETTING_KEYS.adminUserId, "user-b");
    expect((await circleById(env, FIRST_CIRCLE_ID))?.ownerUserId).toBe("user-b");

    await clearSetting(env, SETTING_KEYS.adminUserId);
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
      await expect(setSetting(env, SETTING_KEYS.guildId, "guild-taken")).rejects.toThrow();
      expect(
        await db(env).select().from(schema.settings).where(eq(schema.settings.key, SETTING_KEYS.guildId)).get(),
      ).toBeUndefined();
    } finally {
      await db(env).delete(schema.circles).where(eq(schema.circles.id, "taken"));
    }
  });

  it("brings the first circle back if it has gone missing", async () => {
    await db(env).delete(schema.circles).where(eq(schema.circles.id, FIRST_CIRCLE_ID));
    await setSetting(env, SETTING_KEYS.guildId, "guild-back");
    expect((await circleOfGuild(env, "guild-back"))?.id).toBe(FIRST_CIRCLE_ID);
  });

  it("leaves the circle alone for every other key", async () => {
    await setSetting(env, SETTING_KEYS.timezone, "Europe/London");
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
