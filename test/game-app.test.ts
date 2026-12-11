import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, schema } from "../src/db/index.ts";
import { SETTING_KEYS, setSetting } from "../src/db/settings.ts";
import { createApp } from "../src/http/app.ts";
import { SESSION_COOKIE, issueSession } from "../src/console/cookies.ts";
import { forgetOrganisers } from "../src/http/hub.ts";
import { resetCmsCache } from "../src/cms/client.ts";
import { mediaKeyOf } from "../src/hub/game-app.ts";
import { describe as describeGame } from "../src/hub/social-card.ts";
import { FIRST_CIRCLE_ID } from "../src/circles/index.ts";
import { resetSettings } from "./reset-settings.ts";

/**
 * Each game as its own installable app (src/hub/game-app.ts). What matters:
 * one manifest per game, scoped to that game alone; a game nobody may see has
 * none, test games above all; and a game's pages load with it already linked.
 */
const app = createApp();
const realFetch = globalThis.fetch;
const ORGANISER_ROLE = "role-organiser";
let roles: Record<string, string[]> = {};

/** kith-cms with the one game entry these tests need (src/cms/client.ts). */
let mediaAsked: string[] = [];
const fakeCms = {
  fetch: async (input: RequestInfo | URL) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.startsWith("/_emdash/api/media/file/")) {
      mediaAsked.push(url.pathname);
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
    }
    const collection = url.pathname.split("/").pop()!;
    const items =
      collection === "games"
        ? [
            // The logo (cover) is not the icon; the hero is.
            { id: "e0", status: "published", slug: "umbra", data: { title: "The Age of Umbra", tagline: "Shadows fall.", hero: { id: "h", src: "/_emdash/api/media/file/01AB.01CD.png" }, cover: { id: "m", src: "/_emdash/api/media/file/01AB.LOGO.png" } } },
            { id: "e1", status: "published", slug: "arcs", data: { title: "Arcs", hero: { id: "h2", src: "/_emdash/api/media/file/01AB.ARCS.png" }, cover: { id: "m2", src: "/_emdash/api/media/file/01AB.BOX.png" } } },
          ]
        : [];
    return Response.json({ success: true, data: { items } });
  },
} as unknown as Fetcher;

/** Without Cloudflare Images unless a test hands it one, as in local dev. */
function appEnv(extra: Record<string, unknown> = {}) {
  const { IMAGES: _images, ...rest } = env as typeof env & { IMAGES?: unknown };
  return {
    ...rest,
    CMS: fakeCms,
    CMS_TOKEN: "ec_pat_test",
    CONSOLE_SESSION_SECRET: "a-secret",
    DISCORD_APPLICATION_ID: "app-1",
    DISCORD_CLIENT_SECRET: "shh",
    DISCORD_BOT_TOKEN: "bot-token",
    ...extra,
  } as unknown as typeof env;
}

async function as(userId: string) {
  return `${SESSION_COOKIE}=${await issueSession(appEnv(), userId, new Date())}`;
}

function get(path: string, cookie?: string, extra?: Record<string, unknown>) {
  const headers: Record<string, string> = { accept: "text/html" };
  if (cookie) headers.cookie = cookie;
  return app.fetch(new Request(`https://kith.test${path}`, { headers }), appEnv(extra));
}

beforeEach(async () => {
  roles = {};
  mediaAsked = [];
  forgetOrganisers();
  resetCmsCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const member = url.match(/\/members\/(\d+)/);
    if (member) return Response.json({ roles: roles[member[1]!] ?? [] });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  for (const table of ["campaign_members", "campaigns", "games", "discord_tokens", "users", "settings", "circle_settings"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await resetSettings();
  await setSetting(env, SETTING_KEYS.guildId, "g1", FIRST_CIRCLE_ID);
  await setSetting(env, SETTING_KEYS.organiserRoleId, ORGANISER_ROLE, FIRST_CIRCLE_ID);
  for (const [id, name] of [["1001", "Ada"], ["1003", "Rowan"]] as const) {
    await db(env).insert(schema.users).values({ discordId: id, username: name, globalName: name, feedToken: `t-${id}` });
    await db(env).insert(schema.discordTokens).values({ userId: id, accessToken: "at", refreshToken: "rt", expiresAt: Math.floor(Date.now() / 1000) + 86_400 });
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO games (id, name, category, staging) VALUES ('arcs', 'Arcs', 'board', 0)"),
    env.DB.prepare("INSERT INTO games (id, name, category, staging) VALUES ('test-ti', 'Test TI', 'board', 1)"),
    env.DB.prepare("INSERT INTO games (id, name, category, staging) VALUES ('ti', 'Twilight Imperium', 'board', 0)"),
    env.DB.prepare("INSERT INTO campaigns (id, name, kind, state, visibility, staging) VALUES ('umbra', 'The Age of Umbra', 'run', 'RUNNING', 'public', 0)"),
    env.DB.prepare("INSERT INTO campaigns (id, name, kind, state, visibility, staging) VALUES ('test-rpg', 'Test RPG', 'run', 'RUNNING', 'public', 1)"),
    env.DB.prepare("INSERT INTO campaigns (id, name, kind, state, visibility, staging) VALUES ('secret', 'Secret table', 'run', 'RUNNING', 'members', 0)"),
  ]);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetCmsCache();
});

describe("a game's manifest", () => {
  it("makes the game its own app, scoped to its own path, with an icon cut from its art", async () => {
    const res = await get("/games/umbra/manifest.webmanifest");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/manifest+json");
    expect(res.headers.get("cache-control")).toContain("private");
    expect(await res.json()).toEqual({
      id: "/games/umbra",
      name: "Kith.town: The Age of Umbra",
      short_name: "The Age of Umbra",
      description: "Shadows fall.",
      start_url: "/games/umbra",
      scope: "/games/umbra",
      display: "standalone",
      background_color: "#211d1b",
      theme_color: "#211d1b",
      icons: [
        { src: "/media/01AB.01CD.png/app-icon/192", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/media/01AB.01CD.png/app-icon/512", sizes: "512x512", type: "image/png", purpose: "any" },
      ],
    });
  });

  it("gives a board game one too, its icon cut from its hero, or Kith's icon with no hero", async () => {
    const arcs = (await (await get("/games/arcs/manifest.webmanifest")).json()) as { scope: string; icons: { src: string }[] };
    expect(arcs.scope).toBe("/games/arcs");
    expect(arcs.icons.map((i) => i.src)).toEqual(["/media/01AB.ARCS.png/app-icon/192", "/media/01AB.ARCS.png/app-icon/512"]);
    const ti = (await (await get("/games/ti/manifest.webmanifest")).json()) as { icons: { src: string }[] };
    expect(ti.icons.map((i) => i.src)).toEqual(["/icon-192.png", "/icon-512.png"]);
  });

  it("has none for a test game, or a hidden one, except for whoever may see it", async () => {
    const missing = await (await get("/games/nope/manifest.webmanifest")).json();
    for (const slug of ["test-rpg", "test-ti", "secret"]) {
      const res = await get(`/games/${slug}/manifest.webmanifest`, await as("1001"));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(missing);
    }
    roles["1003"] = [ORGANISER_ROLE];
    for (const slug of ["test-rpg", "test-ti"]) {
      expect((await get(`/games/${slug}/manifest.webmanifest`, await as("1003"))).status).toBe(200);
    }
  });
});

describe("a game's pages", () => {
  it("load with the game's manifest already linked, and its name on the home screen", async () => {
    for (const path of ["/games/umbra", "/games/umbra/house-rules"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<link rel="manifest" href="/games/umbra/manifest.webmanifest" crossorigin="use-credentials" />');
      expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Kith.town: The Age of Umbra" />');
      expect(html).toContain('<link rel="apple-touch-icon" href="/media/01AB.01CD.png/app-icon/180"');
      expect(html).toContain("<title>The Age of Umbra</title>");
    }
  });

  it("say nothing of a test game to anyone who may not see it", async () => {
    const html = await (await get("/games/test-rpg", await as("1001"))).text();
    expect(html).toContain('<div id="root">');
    expect(html).not.toContain("manifest");
    expect(html).not.toContain("Test RPG");
  });
});

describe("a game's icon", () => {
  it("is cut square from the art by Cloudflare Images, with the Kith table drawn over it", async () => {
    const asked: unknown[] = [];
    const IMAGES = {
      input: () => ({
        transform: (t: unknown) => {
          asked.push(t);
          return {
            draw: (_over: unknown, at: unknown) => {
              asked.push(at);
              return { output: async () => ({ response: () => new Response("png") }) };
            },
          };
        },
      }),
    };
    const res = await get("/media/01AB.01CD.png/app-icon/512", undefined, { IMAGES });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(asked).toEqual([
      { width: 512, height: 512, fit: "cover", gravity: "auto" },
      { width: 512, height: 512 },
      { top: 0, left: 0 },
    ]);
    // Apps installed before the table was drawn on still find their icon.
    expect((await get("/media/01AB.01CD.png/icon/512", undefined, { IMAGES })).status).toBe(200);
  });

  it("falls back to Kith's icon without Images, and refuses sizes it doesn't make", async () => {
    const res = await get("/media/01AB.01CE.png/app-icon/192");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect((await get("/media/01AB.01CD.png/app-icon/9999")).status).toBe(404);
  });

  it("reads only Kith's own media keys", () => {
    expect(mediaKeyOf("/media/01AB.01CD.png")).toBe("01AB.01CD.png");
    expect(mediaKeyOf("https://elsewhere.example/a.png")).toBeNull();
    expect(mediaKeyOf(null)).toBeNull();
  });
});

/** The tags a link preview is read from, as the page arrives. */
function meta(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<meta (?:property|name)="([^"]+)" content="([^"]*)"/g)) out[m[1]!] = m[2]!;
  return out;
}

describe("a game's link preview", () => {
  it("unfurls as the game: its name, its tagline, its art cut to size", async () => {
    for (const path of ["/games/umbra", "/games/umbra/join"]) {
      const tags = meta(await (await get(path)).text());
      expect(tags["og:title"]).toBe("The Age of Umbra");
      expect(tags["twitter:title"]).toBe("The Age of Umbra");
      expect(tags["og:description"]).toBe("Shadows fall.");
      expect(tags["description"]).toBe("Shadows fall.");
      expect(tags["og:url"]).toBe(`https://kith.test${path}`);
      expect(tags["og:image"]).toBe("https://kith.test/media/01AB.01CD.png/card");
      expect(tags["twitter:image"]).toBe("https://kith.test/media/01AB.01CD.png/card");
      expect(tags["og:image:width"]).toBe("1200");
      expect(tags["twitter:card"]).toBe("summary_large_image");
      expect(tags["og:site_name"]).toBe("Kith.town");
    }
  });

  it("wears Kith's own card for a game with no art", async () => {
    const tags = meta(await (await get("/games/ti")).text());
    expect(tags["og:title"]).toBe("Twilight Imperium");
    expect(tags["og:image"]).toBe("https://kith.test/og.png");
    // No words of its own: nothing, rather than Kith's.
    expect(tags["og:description"]).toBeUndefined();
  });

  it("is the public card whoever pastes the link: a test or members-only game unfurls as Kith", async () => {
    roles["1003"] = [ORGANISER_ROLE];
    for (const slug of ["test-rpg", "test-ti", "secret", "nope"]) {
      const html = await (await get(`/games/${slug}`, await as("1003"))).text();
      const tags = meta(html);
      expect(tags["og:title"]).toBe("Kith.town");
      expect(tags["og:image"]).toBe("https://kith.town/og.png");
      // (The organiser's own <title> and home-screen name are theirs; a crawler never carries their cookie.)
      const preview = Object.entries(tags).filter(([k]) => /^(og:|twitter:|description$)/.test(k));
      expect(JSON.stringify(preview)).not.toMatch(/Test|Secret/);
    }
  });

  it("has its image cut to 1200x630 by Cloudflare Images, or Kith's card without it", async () => {
    const asked: unknown[] = [];
    const IMAGES = {
      input: () => ({
        transform: (t: unknown) => {
          asked.push(t);
          return { output: async (o: unknown) => (asked.push(o), { response: () => new Response("jpg") }) };
        },
      }),
    };
    const res = await get("/media/01AB.01CD.png/card", undefined, { IMAGES });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(asked).toEqual([{ width: 1200, height: 630, fit: "cover", gravity: "auto" }, { format: "image/jpeg", quality: 85 }]);
    const fallback = await get("/media/01AB.01CF.png/card");
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get("content-type")).toContain("image/png");
  });

  it("describes a game in plain text, short enough to show whole", () => {
    expect(describeGame("Shadows fall.", "A **dark** game, with [links](https://x.example).\n\n- and a list")).toBe(
      "Shadows fall. A dark game, with links. and a list",
    );
    expect(describeGame("Shadows fall.", "Shadows fall. And more.")).toBe("Shadows fall. And more.");
    expect(describeGame(null, null)).toBeNull();
    const long = describeGame("Tagline.", "word ".repeat(100))!;
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith("word…")).toBe(true);
  });
});
