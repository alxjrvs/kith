import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { db, schema } from "../src/db/index.ts";
import { SETTING_KEYS, setSetting } from "../src/db/settings.ts";
import { FIRST_CIRCLE_ID } from "../src/circles/index.ts";
import { canAct, isAdministered } from "../src/hub/visibility.ts";
import { resetSettings } from "./reset-settings.ts";

/**
 * `canAct`, the one rule for who may run a circle (phase 9): its owner, the
 * organisers Kith keeps for it, a holder of its server's organiser role, and,
 * for one campaign, that campaign's GMs. Roles here come off the signed
 * payload (`memberRoles`), so nothing asks Discord.
 */
const FIRST = FIRST_CIRCLE_ID;
const ROLE = "role-org";

beforeEach(async () => {
  for (const table of ["campaign_members", "campaigns", "users"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await resetSettings();
  await db(env).insert(schema.circles).values({ id: "second", name: "Second", slug: "second" }).onConflictDoNothing();
  await env.DB.prepare("DELETE FROM circle_organisers").run();
  await env.DB.prepare("UPDATE circles SET owner_user_id = NULL WHERE id = 'second'").run();
  await env.DB.prepare("UPDATE circles SET owner_user_id = 'owner-1' WHERE id = 'kith'").run();
  await setSetting(env, SETTING_KEYS.organiserRoleId, ROLE, FIRST);
  await db(env).insert(schema.circleOrganisers).values({ circleId: FIRST, userId: "org-1" });
  await db(env).insert(schema.users).values({ discordId: "gm-1", feedToken: "t-gm" });
  await db(env).insert(schema.campaigns).values({ id: "c1", name: "One", kind: "run", circleId: FIRST });
  await db(env).insert(schema.campaigns).values({ id: "c2", name: "Two", kind: "run", circleId: FIRST });
  await db(env).insert(schema.campaignMembers).values({ campaignId: "c1", userId: "gm-1", role: "gm" });
});

const none = { memberRoles: [] as string[] };

describe("canAct", () => {
  it("lets the owner and a stored organiser run the circle without any role", async () => {
    expect(await canAct(env, "owner-1", { circleId: FIRST, ...none })).toBe(true);
    expect(await canAct(env, "org-1", { circleId: FIRST, ...none })).toBe(true);
  });

  it("lets a holder of the circle's organiser role in", async () => {
    expect(await canAct(env, "someone", { circleId: FIRST, memberRoles: [ROLE] })).toBe(true);
    expect(await canAct(env, "someone", { circleId: FIRST, memberRoles: ["other"] })).toBe(false);
  });

  it("lets a GM act on their own campaign, and no other", async () => {
    expect(await canAct(env, "gm-1", { circleId: FIRST, campaignId: "c1", ...none })).toBe(true);
    expect(await canAct(env, "gm-1", { circleId: FIRST, campaignId: "c2", ...none })).toBe(false);
    expect(await canAct(env, "gm-1", { circleId: FIRST, ...none })).toBe(false);
  });

  it("keeps one circle's people out of another", async () => {
    expect(await canAct(env, "owner-1", { circleId: "second", ...none })).toBe(false);
    expect(await canAct(env, "org-1", { circleId: "second", ...none })).toBe(false);
    // The second circle names no role, so the first's role grants nothing there.
    expect(await canAct(env, "someone", { circleId: "second", memberRoles: [ROLE] })).toBe(false);
  });

  it("refuses somebody not signed in", async () => {
    expect(await canAct(env, undefined, { circleId: FIRST, memberRoles: [ROLE] })).toBe(false);
  });
});

describe("isAdministered", () => {
  it("is whether anybody at all could run the circle", async () => {
    expect(await isAdministered(env, FIRST)).toBe(true);
    expect(await isAdministered(env, "second")).toBe(false);
    await db(env).insert(schema.circleOrganisers).values({ circleId: "second", userId: "org-2" });
    expect(await isAdministered(env, "second")).toBe(true);
  });
});
