import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, schema } from "../src/db/index.ts";
import { SETTING_KEYS, setSetting } from "../src/db/settings.ts";
import { funnelView, pruneFunnel, track } from "../src/obs/funnel.ts";
import { roleOutcome } from "../src/obs/role-alert.ts";
import { fakeDiscord } from "./discord.ts";
import { FIRST_CIRCLE_ID } from "../src/circles/index.ts";

/** The way in, written down: counts, people stuck, failures, and the admin told. */
await fakeDiscord();
const realFetch = globalThis.fetch;
let dms: string[] = [];

beforeEach(async () => {
  dms = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/users/@me/channels")) return Response.json({ id: "dm-1009" });
    if (url.endsWith("/channels/dm-1009/messages")) {
      dms.push((JSON.parse(String(init?.body)) as { content: string }).content);
      return Response.json({ id: `m${dms.length}` });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  for (const t of ["funnel_events", "server_requests", "interest_claims", "publications", "users", "settings", "circle_settings"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await setSetting(env, SETTING_KEYS.guildId, "g1", FIRST_CIRCLE_ID);
  await db(env).insert(schema.users).values({ discordId: "2001", username: "newcomer", globalName: "Newcomer", feedToken: "t" });
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the funnel", () => {
  it("counts each step over 30 days and forgets anything past 90", async () => {
    await track(env, "signin.start", { persist: false });
    await track(env, "signin.done", { userId: "2001" });
    await env.DB.prepare("INSERT INTO funnel_events (id, at, step) VALUES ('old', unixepoch() - 100 * 86400, 'signin.start')").run();
    const view = await funnelView(env);
    // Started is logged only: anybody can start one.
    expect(view.counts.find((c) => c.step === "signin.start")).toBeUndefined();
    expect(view.counts.find((c) => c.step === "signin.done")?.n).toBe(1);
    await pruneFunnel(env);
    expect(await env.DB.prepare("SELECT id FROM funnel_events WHERE id = 'old'").first()).toBeNull();
  });

  it("never gets in the way: a step for somebody Kith doesn't know is logged, not thrown", async () => {
    await expect(track(env, "signin.done", { userId: "nobody" })).resolves.toBeUndefined();
  });

  it("lists somebody let in two days ago who hasn't arrived", async () => {
    await db(env).insert(schema.serverRequests).values({
      userId: "2001",
      state: "approved",
      decidedAt: Math.floor(Date.now() / 1000) - 3 * 86_400,
      inviteCode: "inv1",
      inviteExpiresAt: Math.floor(Date.now() / 1000) + 4 * 86_400,
    });
    const view = await funnelView(env);
    expect(view.notJoined.map((r) => r.person.name)).toEqual(["Newcomer"]);
  });

  it("records a role Kith couldn't give, and DMs the admin once a day per campaign", async () => {
    await setSetting(env, SETTING_KEYS.adminUserId, "1009", FIRST_CIRCLE_ID);
    await roleOutcome(env, "2001", "colossus", "no-permission");
    await roleOutcome(env, "2001", "colossus", "no-permission");
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain("Manage Roles");
    await roleOutcome(env, "2001", "colossus", "no-role");
    expect(dms).toHaveLength(2);
    const view = await funnelView(env);
    expect(view.failures.map((f) => f.detail).sort()).toEqual(["no-permission", "no-permission", "no-role"]);
  });

  it("tells the admin once about a missing permission, whichever campaign hit it", async () => {
    await setSetting(env, SETTING_KEYS.adminUserId, "1009", FIRST_CIRCLE_ID);
    await roleOutcome(env, "2001", "colossus", "no-permission");
    await roleOutcome(env, "2001", "umbra", "no-permission");
    expect(dms).toHaveLength(1);
  });

  it("says nothing about somebody simply not in the server yet, or a campaign with no role", async () => {
    await setSetting(env, SETTING_KEYS.adminUserId, "1009", FIRST_CIRCLE_ID);
    await roleOutcome(env, "2001", "colossus", "not-in-server");
    await roleOutcome(env, "2001", "colossus", "no-role-linked");
    expect(dms).toEqual([]);
    expect((await funnelView(env)).failures).toEqual([]);
  });
});
