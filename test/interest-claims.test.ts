import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../src/db/index.ts";
import { SETTING_KEYS, setSetting } from "../src/db/settings.ts";
import { createApp } from "../src/http/app.ts";
import { STATE_COOKIE } from "../src/console/cookies.ts";
import {
  CONFIRM_JOB,
  TELL_JOB,
  confirmClaimsFor,
  confirmClaimsNow,
  normaliseUsername,
  tellAboutClaim,
} from "../src/hub/interest-claims.ts";
import { deleteUserData } from "../src/privacy/delete.ts";
import { fakeDiscord } from "./discord.ts";
import { FIRST_CIRCLE_ID } from "../src/circles/index.ts";
import { resetSettings } from "./reset-settings.ts";

/**
 * Interested by typed Discord username, the fallback for somebody who fell off
 * sign-in: unconfirmed until Discord vouches for the name, and the GM told.
 */
const app = createApp();
const discord = await fakeDiscord();
const realFetch = globalThis.fetch;

let members: Array<{ id: string; username: string }> = [];
let searchRefused = false;
let dms: Array<{ to: string; content: string }> = [];
let invites = 0;
let me = { id: "3001", username: "Newcomer_42", global_name: "New" };

function testEnv() {
  return {
    ...discord.env(env),
    CONSOLE_SESSION_SECRET: "a-secret",
    DISCORD_APPLICATION_ID: "app-1",
    DISCORD_CLIENT_SECRET: "shh",
    DISCORD_BOT_TOKEN: "bot-token",
  };
}

function claim(path: string, username: unknown, origin = "https://kith.test") {
  return app.fetch(
    new Request(`https://kith.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ username }),
    }),
    testEnv(),
  );
}

function claims() {
  return db(env).select().from(schema.interestClaims).all();
}

function signupOf(targetType: "campaign_forming" | "game_day", targetId: string, userId: string) {
  return db(env)
    .select()
    .from(schema.signups)
    .where(and(eq(schema.signups.targetType, targetType), eq(schema.signups.targetId, targetId), eq(schema.signups.userId, userId)))
    .get();
}

beforeEach(async () => {
  members = [];
  searchRefused = false;
  dms = [];
  invites = 0;
  me = { id: "3001", username: "Newcomer_42", global_name: "New" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/oauth2/token")) return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 604800 });
    if (url.endsWith("/users/@me")) return Response.json(me);
    if (url.includes("/members/search")) {
      if (searchRefused) return Response.json({ code: 50001, message: "Missing Access" }, { status: 403 });
      const q = new URL(url).searchParams.get("query")!;
      return Response.json(members.filter((m) => m.username.toLowerCase().startsWith(q)).map((m) => ({ user: m, roles: [] })));
    }
    const member = url.match(/\/members\/(\d+)$/);
    if (member) {
      return members.some((m) => m.id === member[1])
        ? Response.json({ roles: [] })
        : Response.json({ code: 10007, message: "Unknown Member" }, { status: 404 });
    }
    if (/\/members\/\d+\/roles\//.test(url)) return new Response(null, { status: 204 });
    if (url.endsWith("/users/@me/channels")) {
      const { recipient_id } = JSON.parse(String(init?.body)) as { recipient_id: string };
      return Response.json({ id: `dm-${recipient_id}` });
    }
    const dm = url.match(/\/channels\/dm-(\d+)\/messages$/);
    if (dm) {
      dms.push({ to: dm[1]!, content: (JSON.parse(String(init?.body)) as { content: string }).content });
      return Response.json({ id: `m${dms.length}` });
    }
    if (/\/channels\/[^/]+\/invites$/.test(url)) {
      invites++;
      return Response.json({ code: `inv${invites}`, expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() });
    }
    if (/\/channels\/[^/]+\/messages$/.test(url)) return Response.json({ id: "posted" });
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;

  for (const table of [
    "interest_claims",
    "server_requests",
    "signups",
    "campaign_members",
    "game_days",
    "campaigns",
    "games",
    "jobs",
    "publications",
    "discord_tokens",
    "users",
    "settings", "circle_settings",
    "audit_log",
  ]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await resetSettings();
  await setSetting(env, SETTING_KEYS.guildId, "g1", FIRST_CIRCLE_ID);
  await setSetting(env, SETTING_KEYS.schedulingChannelId, "sched-1", FIRST_CIRCLE_ID);
  await setSetting(env, SETTING_KEYS.stagingChannelId, "staging-1", FIRST_CIRCLE_ID);
  await setSetting(env, SETTING_KEYS.adminUserId, "1009", FIRST_CIRCLE_ID);
  await db(env).insert(schema.users).values([
    { discordId: "1003", username: "rowan", feedToken: "t-1003" },
    { discordId: "1009", username: "jrvs", feedToken: "t-1009" },
  ]);
  await db(env).insert(schema.games).values({ id: "daggerheart", name: "Daggerheart", maxPlayers: 5 });
  await db(env).insert(schema.campaigns).values({
    id: "colossus",
    name: "Colossus of the Drylands",
    kind: "run",
    gameId: "daggerheart",
    visibility: "public",
    discordRoleId: "role-colossus",
  });
  await db(env).insert(schema.campaignMembers).values({ campaignId: "colossus", userId: "1003", role: "gm", joinedAt: 1 });
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("typed usernames", () => {
  it("takes the new-style name, with or without @, and refuses old tags", () => {
    expect(normaliseUsername(" @Newcomer_42 ")).toBe("newcomer_42");
    expect(normaliseUsername("a.b")).toBe("a.b");
    expect(normaliseUsername("name#1234")).toBeUndefined();
    expect(normaliseUsername("a..b")).toBeUndefined();
    expect(normaliseUsername("x")).toBeUndefined();
    expect(normaliseUsername(42)).toBeUndefined();
  });
});

describe("leaving a username", () => {
  it("notes an unconfirmed claim, holding no seat, and arms the GM's DM", async () => {
    const res = await claim("/api/hub/campaigns/colossus/interest", "@Newcomer_42");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, username: "newcomer_42" });
    expect(await claims()).toMatchObject([{ username: "newcomer_42", confirmedBy: null }]);
    expect(await db(env).select().from(schema.signups).all()).toEqual([]);
    expect((await db(env).select().from(schema.jobs).where(eq(schema.jobs.kind, TELL_JOB)).all())).toHaveLength(1);

    // Twice is once.
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_42");
    expect(await claims()).toHaveLength(1);
  });

  it("refuses a name that isn't one, a hidden listing, and another site", async () => {
    expect((await claim("/api/hub/campaigns/colossus/interest", "name#1234")).status).toBe(400);
    expect((await claim("/api/hub/campaigns/colossus/interest", "someone", "https://evil.example")).status).toBe(403);
    await db(env).update(schema.campaigns).set({ visibility: "members" }).where(eq(schema.campaigns.id, "colossus"));
    expect((await claim("/api/hub/campaigns/colossus/interest", "someone")).status).toBe(404);
    expect(await claims()).toEqual([]);
  });

  it("tells the GM and the admin it's unconfirmed when nobody in the server has that name", async () => {
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_42");
    const [c] = await claims();
    await tellAboutClaim(env, c!.id);
    await tellAboutClaim(env, c!.id);
    expect(dms.map((d) => d.to).sort()).toEqual(["1003", "1009"]);
    expect(dms[0]!.content).toContain("isn't confirmed");
    expect(await db(env).select().from(schema.signups).all()).toEqual([]);
  });

  it("only hints at a member with that name, and never signs them up on a typed name", async () => {
    members = [{ id: "3001", username: "Newcomer_42" }, { id: "3002", username: "newcomer_420" }];
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_42");
    const [c] = await claims();
    await tellAboutClaim(env, c!.id);
    expect(await db(env).select().from(schema.signups).all()).toEqual([]);
    expect((await claims())[0]).toMatchObject({ confirmedBy: null });
    expect(dms[0]!.content).toContain("There is a @newcomer\\_42 in the Kith server");
  });

  it("caps typed names per hour across Kith", async () => {
    for (let i = 0; i < 30; i++) {
      await env.DB.prepare(
        "INSERT INTO interest_claims (id, target_type, target_id, username) VALUES (?, 'campaign_forming', 'elsewhere', ?)",
      )
        .bind(`x${i}`, `name${i}`)
        .run();
    }
    expect((await claim("/api/hub/campaigns/colossus/interest", "newcomer_42")).status).toBe(429);
  });

  it("stays unconfirmed when Discord won't search members", async () => {
    searchRefused = true;
    members = [{ id: "3001", username: "newcomer_42" }];
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_42");
    const [c] = await claims();
    await tellAboutClaim(env, c!.id);
    expect((await claims())[0]).toMatchObject({ confirmedBy: null });
  });
});

describe("signing in later", () => {
  it("makes the claim a real Interested signup, letting a stranger in", async () => {
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_42");
    const res = await app.fetch(
      new Request("https://kith.test/console/callback?code=c1&state=s1", {
        redirect: "manual",
        headers: { cookie: `${STATE_COOKIE}=s1` },
      }),
      testEnv(),
    );
    expect(res.status).toBe(302);
    // The sign-in doesn't wait: a job does the confirming.
    expect(await signupOf("campaign_forming", "colossus", "3001")).toBeUndefined();
    expect((await db(env).select().from(schema.jobs).where(eq(schema.jobs.kind, CONFIRM_JOB)).all())).toHaveLength(1);
    expect(await confirmClaimsNow(env, "3001")).toBe(1);
    expect((await signupOf("campaign_forming", "colossus", "3001"))?.state).toBe("interested");
    expect((await claims())[0]).toMatchObject({ confirmedBy: "3001" });
    const request = await db(env).select().from(schema.serverRequests).where(eq(schema.serverRequests.userId, "3001")).get();
    expect(request).toMatchObject({ state: "approved", inviteCode: "inv1" });
  });

  it("only for that exact username", async () => {
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_4");
    expect(await confirmClaimsFor(env, { id: "3001", username: "newcomer_42", global_name: null })).toBe(false);
  });

  it("leaves the claim alone when the game has stopped taking signups", async () => {
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_42");
    await db(env).insert(schema.users).values({ discordId: "3001", username: "newcomer_42", feedToken: "t-3001" });
    await db(env).update(schema.campaigns).set({ state: "RUNNING" }).where(eq(schema.campaigns.id, "colossus"));
    expect(await confirmClaimsNow(env, "3001")).toBe(0);
    expect((await claims())[0]).toMatchObject({ confirmedBy: null });
    expect(await db(env).select().from(schema.serverRequests).all()).toEqual([]);
  });

  it("doesn't sign up somebody who was turned away", async () => {
    await claim("/api/hub/campaigns/colossus/interest", "newcomer_42");
    await db(env).insert(schema.users).values({ discordId: "3001", username: "newcomer_42", feedToken: "t-3001" });
    await db(env).insert(schema.serverRequests).values({ userId: "3001", state: "declined" });
    expect(await confirmClaimsNow(env, "3001")).toBe(0);
    expect(await signupOf("campaign_forming", "colossus", "3001")).toBeUndefined();
  });

  it("is forgotten with the rest of their data", async () => {
    await claim("/api/hub/campaigns/colossus/interest", "rowan");
    const receipt = await deleteUserData(env, "1003");
    expect(receipt.removed.interest_claims).toBe(1);
    expect(await claims()).toEqual([]);
  });
});
