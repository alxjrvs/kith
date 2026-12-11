import { resetSettings } from "./reset-settings.ts";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { CIRCLE_KEYS, SETTING_KEYS, getSetting, requireGuildId, setSetting, setGlobalSetting } from "../src/db/settings.ts";
import { adoptionStatements } from "../src/db/seed-sql.ts";
import { FIRST_CIRCLE_ID } from "../src/circles/index.ts";

beforeEach(async () => {
  await resetSettings();
});

describe("settings", () => {
  it("round-trips JSON values and overwrites in place", async () => {
    await setSetting(env, SETTING_KEYS.guildId, "123", FIRST_CIRCLE_ID);
    expect(await getSetting(env, SETTING_KEYS.guildId, FIRST_CIRCLE_ID)).toBe("123");

    await setSetting(env, SETTING_KEYS.guildId, "456", FIRST_CIRCLE_ID);
    expect(await getSetting(env, SETTING_KEYS.guildId, FIRST_CIRCLE_ID)).toBe("456");

    await setSetting(env, "feature.flags", { polls: true }, FIRST_CIRCLE_ID);
    expect(await getSetting(env, "feature.flags", FIRST_CIRCLE_ID)).toEqual({ polls: true });
  });

  it("says plainly when cutover has not seeded the guild id", async () => {
    await expect(requireGuildId(env, FIRST_CIRCLE_ID)).rejects.toThrow(/not seeded — run the cutover/);
    await setSetting(env, SETTING_KEYS.guildId, "123", FIRST_CIRCLE_ID);
    expect(await requireGuildId(env, FIRST_CIRCLE_ID)).toBe("123");
  });

  it("accepts the SQL the id-adoption script emits", async () => {
    for (const statement of adoptionStatements("999", "chan-1", "America/New_York")) {
      await env.DB.prepare(statement).run();
    }
    expect(await getSetting(env, SETTING_KEYS.guildId, FIRST_CIRCLE_ID)).toBe("999");
    expect(await getSetting(env, SETTING_KEYS.schedulingChannelId, FIRST_CIRCLE_ID)).toBe("chan-1");
    expect(await getSetting(env, SETTING_KEYS.timezone, FIRST_CIRCLE_ID)).toBe("America/New_York");
  });

  it("keeps Kith's own keys global and the rest on the circle", async () => {
    await setGlobalSetting(env, SETTING_KEYS.googleSyncToken, "cursor");
    await setSetting(env, SETTING_KEYS.timezone, "Europe/Paris", FIRST_CIRCLE_ID);
    const global = await env.DB.prepare("SELECT key FROM settings").all<{ key: string }>();
    const circle = await env.DB.prepare("SELECT key FROM circle_settings WHERE circle_id = 'kith'").all<{ key: string }>();
    expect(global.results.map((r) => r.key)).toEqual([SETTING_KEYS.googleSyncToken]);
    expect(circle.results.map((r) => r.key)).toEqual([SETTING_KEYS.timezone]);
  });

  it("reads each circle's own value", async () => {
    await env.DB.prepare("INSERT OR IGNORE INTO circles (id, name, slug) VALUES ('second', 'Second', 'second')").run();
    try {
      await setSetting(env, SETTING_KEYS.timezone, "Europe/Paris", FIRST_CIRCLE_ID);
      await setSetting(env, SETTING_KEYS.timezone, "Asia/Tokyo", "second");
      await setSetting(env, SETTING_KEYS.guildId, "guild-second", "second");
      expect(await getSetting(env, SETTING_KEYS.timezone, FIRST_CIRCLE_ID)).toBe("Europe/Paris");
      expect(await getSetting(env, SETTING_KEYS.timezone, "second")).toBe("Asia/Tokyo");
      expect(await requireGuildId(env, "second")).toBe("guild-second");
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM circle_settings WHERE circle_id = 'second'"),
        env.DB.prepare("DELETE FROM circles WHERE id = 'second'"),
      ]);
    }
  });

  it("settles the global rows in migration 0031: the newer word wins, then they go", async () => {
    await setSetting(env, SETTING_KEYS.pollWindowHours, 72, FIRST_CIRCLE_ID);
    await setSetting(env, SETTING_KEYS.jeopardyLeadHours, 24, FIRST_CIRCLE_ID);
    // One the old Worker wrote after 0029 copied it, and one 0029 already had.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '48', unixepoch() + 5)").bind(
        SETTING_KEYS.pollWindowHours,
      ),
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '12', unixepoch() - 60)").bind(
        SETTING_KEYS.jeopardyLeadHours,
      ),
      env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '\"token-1\"')").bind(SETTING_KEYS.googleSyncToken),
    ]);

    for (const query of settle()) await env.DB.prepare(query).run();

    expect(await getSetting(env, SETTING_KEYS.pollWindowHours, FIRST_CIRCLE_ID)).toBe(48);
    expect(await getSetting(env, SETTING_KEYS.jeopardyLeadHours, FIRST_CIRCLE_ID)).toBe(24);
    const left = await env.DB.prepare("SELECT key FROM settings ORDER BY key").all<{ key: string }>();
    expect(left.results.map((r) => r.key)).toEqual([SETTING_KEYS.googleSyncToken]);
  });

  it("copies and removes every one of a circle's keys in migration 0031, and none of Kith's own", () => {
    const [copy, remove] = settle();
    const keys = (sql: string | undefined) =>
      new Set([...(sql ?? "").matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]).filter((k) => k !== "kith" && k !== "$"));
    expect(keys(copy)).toEqual(CIRCLE_KEYS);
    expect(keys(remove)).toEqual(new Set([...CIRCLE_KEYS, SETTING_KEYS.guildId]));
  });

  it("copies every one of a circle's keys in migration 0029, and none of Kith's own", () => {
    const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0029_"));
    const copy = migration?.queries.find((q) => q.includes("INSERT OR IGNORE INTO `circle_settings`")) ?? "";
    const listed = [...copy.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]).filter((k) => k !== "kith");
    expect(new Set(listed)).toEqual(CIRCLE_KEYS);
  });
});

/** Migration 0031's statements after its circle backfills: copy, then delete. */
function settle(): string[] {
  const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0031_"));
  if (!migration) throw new Error("no migration 0031");
  return migration.queries.filter((q) => !q.includes("UPDATE `campaigns`") && !/UPDATE `(games|game_days|date_polls)`/.test(q));
}
