import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, schema } from "../src/db/index.ts";
import { createApp } from "../src/http/app.ts";
import {
  SESSION_COOKIE,
  STATE_COOKIE,
  issueLoginToken,
  issueSession,
  readCookie,
  readLoginToken,
  readSession,
  readSessionClaim,
} from "../src/console/cookies.ts";
import { sessionFrom } from "../src/console/session.ts";
import { SCOPE, storedTokens } from "../src/console/oauth.ts";

/**
 * Discord is the only identity system, and this is the file where that could
 * quietly stop being true. The scope test is the important one: `identify` and
 * nothing else, because the cheapest way to guarantee roles never come from the
 * user's token is never to have asked for them.
 */
const app = createApp();
const realFetch = globalThis.fetch;

const NOW = new Date("2026-09-14T12:00:00Z");

let tokenResponse: () => Response;
let meResponse: () => Response;
let tokenRequests: { url: string; body: Record<string, string> }[] = [];

function consoleEnv() {
  return { ...env, CONSOLE_SESSION_SECRET: "a-secret", DISCORD_APPLICATION_ID: "app-1", DISCORD_CLIENT_SECRET: "shh" };
}

/** The front door is public: `/console/login` starts OAuth for anybody. */
async function login(cookie?: string) {
  return get("/console/login", cookie);
}

function get(path: string, cookie?: string) {
  return app.fetch(
    new Request(`https://kith.test${path}`, {
      redirect: "manual",
      ...(cookie ? { headers: { cookie } } : {}),
    }),
    consoleEnv(),
  );
}

beforeEach(async () => {
  tokenRequests = [];
  tokenResponse = () =>
    Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 604_800 });
  meResponse = () => Response.json({ id: "1001", username: "ada", global_name: "Ada" });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/oauth2/token")) {
      tokenRequests.push({
        url,
        body: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
      });
      return tokenResponse();
    }
    if (url.includes("/users/@me")) return meResponse();
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  await env.DB.prepare("DELETE FROM discord_tokens").run();
  await env.DB.prepare("DELETE FROM users").run();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the authorize redirect", () => {
  it("asks for identify and nothing else", async () => {
    const response = await login();
    expect(response.status).toBe(302);

    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(location.searchParams.get("scope")).toBe(SCOPE);
    expect(SCOPE).toBe("identify");
    // The invariant, checked the bluntest way there is.
    expect(response.headers.get("location")).not.toContain("guilds");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("redirect_uri")).toBe("https://kith.test/console/callback");
  });

  it("mints a state and remembers it in a cookie of its own", async () => {
    const response = await login();
    const state = new URL(response.headers.get("location")!).searchParams.get("state");
    const cookie = response.headers.get("set-cookie") ?? "";

    // Random, with an expiry and Kith's signature, so a callback in another browser can trust it.
    expect(state).toMatch(/^[0-9a-f]{32}\.\d+\.[0-9a-f]{64}$/);
    expect(readCookie(cookie.split(";")[0], STATE_COOKIE)).toBe(state);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("mints a different state every time", async () => {
    const one = new URL((await login()).headers.get("location")!);
    const two = new URL((await login()).headers.get("location")!);
    expect(one.searchParams.get("state")).not.toBe(two.searchParams.get("state"));
  });
});

describe("the front door", () => {
  it("starts a login for anybody, with no link from Discord", async () => {
    // Public on purpose (src/console/link.ts). What protects a login is the
    // state check at the callback, which the tests above cover.
    const res = await get("/console/login");
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).hostname).toBe("discord.com");
    expect(readCookie(res.headers.get("set-cookie") ?? "", STATE_COOKIE)).toBeTruthy();
  });

  it("ignores a leftover token from an old /console link", async () => {
    expect((await get("/console/login?t=made-up")).status).toBe(302);
  });
});

describe("the callback", () => {
  it("refuses a state that does not match, without exchanging anything", async () => {
    const response = await get("/console/callback?code=c1&state=theirs", `${STATE_COOKIE}=ours`);

    expect(response.status).toBe(400);
    // The code is worth nothing until the state has checked out.
    expect(tokenRequests).toEqual([]);
  });

  it("sends somebody who cancelled on Discord back to their page, to try another way", async () => {
    const response = await get(
      "/console/callback?error=access_denied&state=s1",
      `${STATE_COOKIE}=s1; kith_next=${encodeURIComponent("/games/colossus?signup=in&for=campaign:colossus")}`,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/games/colossus?signup=in&for=campaign%3Acolossus&signin=cancelled",
    );
    expect(response.headers.get("set-cookie") ?? "").not.toMatch(new RegExp(`${SESSION_COOKIE}=[^;]`));
    expect(tokenRequests).toEqual([]);
  });

  it("doesn't bounce anybody around on a cancel with somebody else's state", async () => {
    const response = await get("/console/callback?error=access_denied&state=theirs", `${STATE_COOKIE}=ours`);
    expect(response.status).toBe(400);
  });

  it("refuses a callback with no state cookie at all", async () => {
    const response = await get("/console/callback?code=c1&state=theirs");
    expect(response.status).toBe(400);
    // Every error page says who to text.
    expect(await response.text()).toContain("sms:+17814757398");
    expect(tokenRequests).toEqual([]);
  });

  it("exchanges the code, stores the pair, and sets a session", async () => {
    const response = await get("/console/callback?code=c1&state=s1", `${STATE_COOKIE}=s1`);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/console");
    expect(tokenRequests[0]?.body).toMatchObject({
      grant_type: "authorization_code",
      code: "c1",
      client_id: "app-1",
      client_secret: "shh",
      redirect_uri: "https://kith.test/console/callback",
    });
    // No PKCE: Kith is a confidential client and Discord's acceptance of a
    // verifier is undocumented.
    expect(tokenRequests[0]?.body).not.toHaveProperty("code_verifier");

    expect(await storedTokens(env, "1001")).toMatchObject({
      accessToken: "at-1",
      refreshToken: "rt-1",
    });
    // The names are a cache, refreshed by every sighting.
    expect(await db(env).select().from(schema.users).get()).toMatchObject({
      discordId: "1001",
      globalName: "Ada",
    });

    const cookies = response.headers.getSetCookie();
    const session = cookies.find((line) => line.startsWith(`${SESSION_COOKIE}=`));
    expect(session).toContain("HttpOnly");
    expect(session).toContain("Secure");
    expect(session).toContain("SameSite=Lax");
    expect(session).toContain("Path=/");
  });

  it("says so plainly when Discord refuses the exchange", async () => {
    tokenResponse = () => new Response("nope", { status: 401 });
    const response = await get("/console/callback?code=c1&state=s1", `${STATE_COOKIE}=s1`);

    expect(response.status).toBe(502);
    expect(await storedTokens(env, "1001")).toBeUndefined();
  });
});

describe("the session cookie", () => {
  it("round-trips the person who logged in", async () => {
    const e = consoleEnv();
    const cookie = await issueSession(e, "1001", NOW);
    expect(await readSession(e, cookie, NOW)).toBe("1001");
  });

  it("refuses one that has been edited", async () => {
    const e = consoleEnv();
    const cookie = await issueSession(e, "1001", NOW);
    const tampered = cookie.replace("1001", "9999");

    // Not "wrong user" — undefined. A tampered cookie, an expired one and a
    // missing one are all "not logged in".
    expect(await readSession(e, tampered, NOW)).toBeUndefined();
  });

  it("refuses one signed with a different secret", async () => {
    const cookie = await issueSession(consoleEnv(), "1001", NOW);
    const elsewhere = { ...consoleEnv(), CONSOLE_SESSION_SECRET: "another-secret" };
    expect(await readSession(elsewhere, cookie, NOW)).toBeUndefined();
  });

  it("refuses one that has expired", async () => {
    const e = consoleEnv();
    const cookie = await issueSession(e, "1001", NOW);
    const twoMonthsOn = new Date(NOW.getTime() + 61 * 86_400_000);
    expect(await readSession(e, cookie, twoMonthsOn)).toBeUndefined();
  });

  it("refuses nonsense without throwing", async () => {
    const e = consoleEnv();
    for (const cookie of ["", "x", "a.b", "1001.9999999999.zz", "1001.9999999999." + "0".repeat(64)]) {
      expect(await readSession(e, cookie, NOW)).toBeUndefined();
    }
  });
});

function postLink(token: string, origin = "https://kith.test") {
  return app.fetch(
    new Request("https://kith.test/console/login/discord", {
      method: "POST",
      redirect: "manual",
      headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: token }),
    }),
    consoleEnv(),
  );
}

describe("signing in from Discord", () => {
  it("a /console token signs in whoever opens it, for ten minutes", async () => {
    const e = consoleEnv();
    const token = await issueLoginToken(e, "1001", NOW);
    expect(await readLoginToken(e, token, NOW)).toBe("1001");
    expect(await readLoginToken(e, token, new Date(NOW.getTime() + 11 * 60_000))).toBeUndefined();
    expect(await readLoginToken(e, token.replace("1001", "1002"), NOW)).toBeUndefined();
  });

  it("is never mistaken for a session, nor a session for it", async () => {
    const e = consoleEnv();
    const token = await issueLoginToken(e, "1001", NOW);
    const session = await issueSession(e, "1001", NOW);
    expect(await readSession(e, token, NOW)).toBeUndefined();
    expect(await readLoginToken(e, session, NOW)).toBeUndefined();
  });

  it("the link names the account, and signs in only when pressed", async () => {
    const e = consoleEnv();
    await env.DB.prepare(
      "INSERT INTO users (discord_id, username, global_name, feed_token, created_at) VALUES ('1001', 'ada', 'Ada <L>', 'ft-1001', unixepoch() - 60)",
    ).run();
    const token = await issueLoginToken(e, "1001", new Date());

    const page = await get(`/console/login/discord?t=${encodeURIComponent(token)}&next=/games`);
    expect(page.status).toBe(200);
    expect(page.headers.get("set-cookie")).toBeNull();
    const html = await page.text();
    expect(html).toContain("Ada &#60;L&#62;");
    expect(html).toContain('method="post"');
    expect(html).toContain('name="next" value="/games"');
    expect(html).not.toContain("no-referrer");

    const response = await postLink(token);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/");

    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const claim = await readSessionClaim(e, readCookie(cookie, SESSION_COOKIE), new Date());
    expect(claim).toMatchObject({ userId: "1001", via: "discord" });
    expect(await sessionFrom(e, cookie, new Date())).toEqual({ userId: "1001" });

    // Deleting your data signs you out everywhere, link or not, and a row made
    // again later by a click in Discord does not bring an older session back.
    await env.DB.prepare("DELETE FROM users").run();
    expect(await sessionFrom(e, cookie, new Date())).toBeUndefined();
    await env.DB.prepare(
      "INSERT INTO users (discord_id, username, feed_token, created_at) VALUES ('1001', 'ada', 'ft-2', unixepoch() + 5)",
    ).run();
    expect(await sessionFrom(e, cookie, new Date())).toBeUndefined();
  });

  it("refuses a press posted from another site", async () => {
    const token = await issueLoginToken(consoleEnv(), "1001", new Date());
    const response = await postLink(token, "https://evil.example");
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("refuses a link that has run out, and sets nothing", async () => {
    const token = await issueLoginToken(consoleEnv(), "1001", new Date(Date.now() - 11 * 60_000));
    expect((await get(`/console/login/discord?t=${encodeURIComponent(token)}`)).status).toBe(400);
    const response = await postLink(token);
    expect(response.status).toBe(400);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("an oauth session still needs its token pair", async () => {
    const e = consoleEnv();
    const cookie = `${SESSION_COOKIE}=${await issueSession(e, "1001", new Date())}`;
    expect(await sessionFrom(e, cookie, new Date())).toBeUndefined();
  });
});

describe("staying signed in", () => {
  beforeEach(async () => {
    await env.DB.prepare(
      "INSERT INTO users (discord_id, username, feed_token, created_at) VALUES ('1001', 'ada', 'ft-1001', unixepoch() - 30 * 86400)",
    ).run();
  });

  it("renews a session over a week old on its next use, even on an asset page", async () => {
    const e = consoleEnv();
    const old = await issueSession(e, "1001", new Date(Date.now() - 8 * 86_400_000), "discord");
    const assets = {
      // Response.redirect's headers are immutable, as ASSETS.fetch's are.
      fetch: async () => Response.redirect("https://kith.test/elsewhere", 302),
    };
    const response = await app.fetch(
      new Request("https://kith.test/some/page", { headers: { cookie: `${SESSION_COOKIE}=${old}` } }),
      { ...consoleEnv(), ASSETS: assets },
    );
    expect(response.status).toBe(302);
    const set = response.headers.get("set-cookie") ?? "";
    expect(set).toContain(`${SESSION_COOKIE}=`);
    const fresh = readCookie(set.split(";")[0], SESSION_COOKIE);
    const claim = await readSessionClaim(e, fresh, new Date());
    expect(claim).toMatchObject({ userId: "1001", via: "discord" });
    expect(claim!.expiresAt).toBeGreaterThan(Date.now() / 1000 + 59 * 86_400);
  });

  it("never revives a session that no longer stands", async () => {
    await env.DB.prepare("DELETE FROM users").run();
    const old = await issueSession(consoleEnv(), "1001", new Date(Date.now() - 8 * 86_400_000), "discord");
    const response = await get("/healthz", `${SESSION_COOKIE}=${old}`);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("leaves a recent session alone", async () => {
    const recent = await issueSession(consoleEnv(), "1001", new Date());
    const response = await get("/healthz", `${SESSION_COOKIE}=${recent}`);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("never renews over a sign-out", async () => {
    const old = await issueSession(consoleEnv(), "1001", new Date(Date.now() - 8 * 86_400_000));
    const response = await app.fetch(
      new Request("https://kith.test/console/logout", {
        method: "POST",
        redirect: "manual",
        headers: { cookie: `${SESSION_COOKIE}=${old}` },
      }),
      consoleEnv(),
    );
    const set = response.headers.get("set-cookie") ?? "";
    expect(set).toContain("Max-Age=0");
    expect(set.match(new RegExp(`${SESSION_COOKIE}=`, "g"))).toHaveLength(1);
  });
});

describe("opening the Discord app, and finishing in another browser", () => {
  it("the site's button gets a page that tries the app, with the website to fall back to", async () => {
    const response = await get("/console/login?app=1&next=/games");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("discord://-/oauth2/authorize?");
    expect(html).toContain("intent://-/oauth2/authorize?");
    expect(html).toContain("package=com.discord");
    // The app is asked to consent; the website keeps prompt=none.
    expect(html).toMatch(/discord:\/\/-\/oauth2\/authorize\?[^"]*prompt=consent/);
    expect(html).toMatch(/"web":"https:\/\/discord\.com\/oauth2\/authorize\?[^"]*prompt=none/);
    expect(html).toContain("scope=identify");
    expect(response.headers.get("set-cookie")).toContain(`${STATE_COOKIE}=`);
  });

  it("shows a code, not a session, where Discord sent them back", async () => {
    const start = await get("/console/login?app=1&next=/games");
    const state = readCookie(start.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)!;

    // Another browser: no state cookie.
    const elsewhere = await get(`/console/callback?code=c1&state=${encodeURIComponent(state)}`);
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.headers.get("set-cookie") ?? "").not.toMatch(new RegExp(`${SESSION_COOKIE}=[^;]`));
    const code = (await elsewhere.text()).match(/class="code">(\d{3}) (\d{3})</)!.slice(1).join("");

    // Back where they started, with its state cookie: the code signs that browser in.
    const back = await app.fetch(
      new Request("https://kith.test/console/login/handoff", {
        method: "POST",
        redirect: "manual",
        headers: {
          origin: "https://kith.test",
          "content-type": "application/x-www-form-urlencoded",
          cookie: `${STATE_COOKIE}=${state}; kith_next=%2Fgames`,
        },
        body: new URLSearchParams({ code: `${code.slice(0, 3)} ${code.slice(3)}` }),
      }),
      consoleEnv(),
    );
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/games");
    expect(back.headers.get("set-cookie")).toMatch(new RegExp(`${SESSION_COOKIE}=[^;]`));
  });

  function redeem(state: string, code: string) {
    return app.fetch(
      new Request("https://kith.test/console/login/handoff", {
        method: "POST",
        redirect: "manual",
        headers: { origin: "https://kith.test", "content-type": "application/x-www-form-urlencoded", cookie: `${STATE_COOKIE}=${state}` },
        body: new URLSearchParams({ code }),
      }),
      consoleEnv(),
    );
  }

  it("takes five wrong codes, then nothing", async () => {
    const start = await get("/console/login?app=1");
    const state = readCookie(start.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)!;
    const shown = await (await get(`/console/callback?code=c1&state=${encodeURIComponent(state)}`)).text();
    const code = shown.match(/class="code">(\d{3}) (\d{3})</)!.slice(1).join("");
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect((await redeem(state, wrong)).status).toBe(400);
    expect((await redeem(state, code)).status).toBe(400);
    // Spent, it no longer holds the sign-in against another account.
    meResponse = () => Response.json({ id: "2002", username: "bea", global_name: "Bea" });
    const next = await get(`/console/callback?code=c2&state=${encodeURIComponent(state)}`);
    expect(await next.text()).toContain("<strong>Bea</strong>");
  });

  it("won't take a code from a browser holding a different sign-in's state", async () => {
    const a = await get("/console/login?app=1");
    const stateA = readCookie(a.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)!;
    const shown = await (await get(`/console/callback?code=c1&state=${encodeURIComponent(stateA)}`)).text();
    const code = shown.match(/class="code">(\d{3}) (\d{3})</)!.slice(1).join("");
    const b = await get("/console/login?app=1");
    const stateB = readCookie(b.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)!;
    expect((await redeem(stateB, code)).status).toBe(400);
  });

  it("names the account on the code page, and never hands a sign-in to another account", async () => {
    const start = await get("/console/login?app=1");
    const state = readCookie(start.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)!;
    const first = await get(`/console/callback?code=c1&state=${encodeURIComponent(state)}`);
    expect(await first.text()).toContain("<strong>Ada</strong>");
    // The same person again (a lost code page): a fresh code.
    const again = await get(`/console/callback?code=c2&state=${encodeURIComponent(state)}`);
    expect(again.status).toBe(200);
    expect(await again.text()).toContain('class="code"');
    // Somebody else on the same sign-in: refused.
    meResponse = () => Response.json({ id: "2002", username: "eve", global_name: "Eve" });
    const other = await get(`/console/callback?code=c3&state=${encodeURIComponent(state)}`);
    expect(other.status).toBe(400);
    expect(await other.text()).not.toContain('class="code"');
  });

  it("a reload of the app page keeps its sign-in and doesn't relaunch the app", async () => {
    const start = await get("/console/login?app=1");
    const state = readCookie(start.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)!;
    const reload = await get("/console/login?app=1&resume=1", `${STATE_COOKIE}=${state}`);
    expect(readCookie(reload.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)).toBe(state);
    expect(await reload.text()).toContain('"launch":false');
    // A button pressed again starts afresh and opens the app.
    const pressed = await get("/console/login?app=1", `${STATE_COOKIE}=${state}`);
    expect(readCookie(pressed.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)).not.toBe(state);
    expect(await pressed.text()).toContain('"launch":true');
    // Back to it once signed in: straight on.
    await env.DB.prepare(
      "INSERT INTO users (discord_id, username, feed_token, created_at) VALUES ('1001', 'ada', 'ft-1001', unixepoch() - 60)",
    ).run();
    const session = await issueSession(consoleEnv(), "1001", new Date(), "discord");
    const back = await get("/console/login?app=1&resume=1&next=/games", `${SESSION_COOKIE}=${session}`);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("/games");
  });

  it("spends a try on every guess, even side by side", async () => {
    const start = await get("/console/login?app=1");
    const state = readCookie(start.headers.get("set-cookie")!.split(";")[0], STATE_COOKIE)!;
    const shown = await (await get(`/console/callback?code=c1&state=${encodeURIComponent(state)}`)).text();
    const code = shown.match(/class="code">(\d{3}) (\d{3})</)!.slice(1).join("");
    const wrong = code === "000000" ? "111111" : "000000";
    const results = await Promise.all(Array.from({ length: 8 }, () => redeem(state, wrong)));
    expect(results.every((r) => r.status === 400)).toBe(true);
    expect((await redeem(state, code)).status).toBe(400);
  });

  it("refuses a state Kith didn't sign, without asking Discord anything", async () => {
    const response = await get(`/console/callback?code=c1&state=${"a".repeat(32)}.9999999999.${"0".repeat(64)}`);
    expect(response.status).toBe(400);
    expect(tokenRequests).toEqual([]);
  });
});
