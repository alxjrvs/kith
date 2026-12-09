import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, schema } from "../src/db/index.ts";
import { createApp } from "../src/http/app.ts";
import { countView, pruneViews, viewsByPage } from "../src/obs/views.ts";
import { track } from "../src/obs/funnel.ts";
import { fakeDiscord } from "./discord.ts";

/** Visit counts: a number per page per day, for pages the viewer may see, and nothing about who. */
const app = createApp();
const discord = await fakeDiscord();

function view(input: unknown, origin = "https://kith.test") {
  return app.fetch(
    new Request("https://kith.test/api/hub/view", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(input),
    }),
    { ...discord.env(env), CONSOLE_SESSION_SECRET: "a-secret" },
  );
}

function rows() {
  return db(env).select().from(schema.pageViews).all();
}

beforeEach(async () => {
  for (const t of ["page_views", "funnel_events", "campaign_members", "campaigns", "games", "users"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await db(env).insert(schema.games).values({ id: "daggerheart", name: "Daggerheart", maxPlayers: 5 });
  await db(env).insert(schema.campaigns).values({
    id: "colossus",
    name: "Colossus of the Drylands",
    kind: "run",
    gameId: "daggerheart",
    visibility: "public",
  });
});

describe("counting a page opened", () => {
  it("counts the front page and a game's page, signed out, once per open", async () => {
    expect((await view({ page: "front" })).status).toBe(204);
    await view({ page: "game", id: "colossus" });
    await view({ page: "game", id: "colossus" });
    const byTarget = Object.fromEntries((await rows()).map((r) => [r.target, r]));
    expect(byTarget.front).toMatchObject({ signedIn: 0, n: 1 });
    expect(byTarget["campaign:colossus"]).toMatchObject({ signedIn: 0, n: 2 });
  });

  it("never counts a test game", async () => {
    await db(env).update(schema.campaigns).set({ staging: 1 }).where(eq(schema.campaigns.id, "colossus"));
    await view({ page: "game", id: "colossus" });
    expect(await rows()).toEqual([]);
  });

  it("counts nothing for a page that isn't there, isn't public, or came from another site", async () => {
    await view({ page: "game", id: "no-such-game" });
    await view({ page: "game-day", id: "nope" });
    await view({ page: "made-up" });
    await view({ page: "front" }, "https://evil.example");
    await app.fetch(new Request("https://kith.test/api/hub/view", { method: "POST", body: '{"page":"front"}' }), {
      ...discord.env(env),
      CONSOLE_SESSION_SECRET: "a-secret",
    });
    await db(env).update(schema.campaigns).set({ visibility: "members" }).where(eq(schema.campaigns.id, "colossus"));
    expect((await view({ page: "game", id: "colossus" })).status).toBe(204);
    expect(await rows()).toEqual([]);
  });
});

describe("the console's view", () => {
  it("puts views beside signups for the same game over 30 days, and forgets past 90", async () => {
    await countView(env, "campaign:colossus", false);
    await countView(env, "campaign:colossus", false);
    await countView(env, "campaign:colossus", true);
    await countView(env, "front", false);
    await countView(env, "front", false, new Date(Date.now() - 40 * 86_400_000));
    await countView(env, "front", false, new Date(Date.now() - 100 * 86_400_000));
    await db(env).insert(schema.users).values({ discordId: "2001", username: "ada", feedToken: "t" });
    await track(env, "signup.made", { userId: "2001", target: "campaign:colossus", detail: "interested" });

    const pages = await viewsByPage(env);
    expect(pages).toEqual([
      { target: "campaign:colossus", signedOut: 2, signedIn: 1, signups: 1 },
      { target: "front", signedOut: 1, signedIn: 0, signups: 0 },
    ]);
    await pruneViews(env);
    expect((await rows()).length).toBe(4);
  });
});
