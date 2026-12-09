import { Hono } from "hono";
import { legacyRedirect } from "./legacy-host.ts";
import type { Env } from "../env.ts";
import { verifyDiscordRequest } from "../discord/verify.ts";
import { handleInteraction } from "../discord/interactions.ts";
import type { Interaction } from "../discord/types.ts";
import {
  NEXT_COOKIE,
  SESSION_COOKIE,
  STATE_COOKIE,
  clear,
  nextCookie,
  nextFromCookie,
  safeNext,
  mintSignedState,
  readSignedState,
  readCookie,
  sessionCookie,
  stateCookie,
  issueSession,
  readLoginToken,
  readSessionClaim,
  renewing,
} from "../console/cookies.ts";
import { appAuthorizeUrls, authorizeUrl, exchangeCode, identify, storeTokens } from "../console/oauth.ts";
import { appLaunchPage, handoffCodePage, redeemHandoff, startHandoff } from "../console/handoff.ts";
import { sessionFrom } from "../console/session.ts";
import { errorPage, loginLinkPage } from "../console/login-link-page.ts";
import { getUser } from "../db/users.ts";
import { confirmClaimsFor } from "../hub/interest-claims.ts";
import { funnelView, track } from "../obs/funnel.ts";
import { viewsByPage } from "../obs/views.ts";
import { deleteUserData, describeReceipt } from "../privacy/delete.ts";
import { feedFor, gameFeedFor, icsResponse } from "../ics/feed.ts";
import { feedsPanel, rotateFeedToken } from "../ics/feeds-panel.ts";
import { NotConfigured, isOrganiser } from "../console/roles.ts";
import { campaignSummaries, gameDaySummaries, gameSummaries } from "../console/api.ts";
import { doorRows, letIn, turnAway } from "../hub/server-door.ts";
import { markSuggestion, stopSignRows, suggestionRows } from "../hub/safety.ts";
import { campaignPage } from "../console/campaign.ts";
import { campaignHistory } from "../console/campaign-history.ts";
import { campaignStats, gameDayStats } from "../console/stats.ts";
import { campaignPolls } from "../console/campaign-polls.ts";
import { gameDayPage } from "../console/game-day.ts";
import { monthGrid } from "../console/month.ts";
import { deleteGame, gameRows } from "../console/games.ts";
import { InvalidSetting, putSetting, settingsView } from "../console/settings.ts";
import { hubRoutes } from "./hub.ts";
import { gameAppRoutes, squareIcon } from "./game-apps.ts";
import { cardImage } from "./social-card.ts";
import { media } from "../cms/client.ts";
import { InvalidListing, updateCatalogEntry, updateListing } from "../hub/write.ts";
import { InvalidKnowledge, addLink, putPage, removeLink, removePage, tableExists } from "../hub/knowledge.ts";
import { auditActors, auditPage } from "../console/audit.ts";
import { agendaBetween, windowAround } from "../console/agenda.ts";
import { sessionDetail } from "../console/session-detail.ts";
import { writeRecap } from "../logs/recap.ts";
import { storedWatch } from "../google/watch.ts";
import { armSync } from "../google/sync.ts";
import { cancelPlayed, cancelSession, lockSession } from "../sessions/lifecycle.ts";
import { SETTING_DEFAULTS, SETTING_KEYS, settingOr } from "../db/settings.ts";
import { openPollFromConsole } from "../console/polls.ts";
import { InvalidCampaign, createCampaign, updateCampaign } from "../campaigns/write.ts";
import { IllegalTransition, transition, type CampaignState } from "../campaigns/lifecycle.ts";
import {
  IllegalDayTransition,
  transition as transitionGameDay,
  type GameDayState,
} from "../game-days/lifecycle.ts";
import {
  InvalidGame,
  putGame,
  putMember,
  removeMember,
  rosterRows,
} from "../campaigns/roster-write.ts";

/** A same-origin path with one query parameter set. */
function withQuery(path: string, key: string, value: string): string {
  const url = new URL(path, "https://kith.invalid");
  url.searchParams.set(key, value);
  return url.pathname + url.search;
}

export function createApp() {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

  app.use("*", async (c, next) => {
    const to = legacyRedirect(c.req.method, new URL(c.req.url));
    if (to) return c.redirect(to, 301);
    await next();
  });

  /**
   * A session in use is renewed for another full term once it is a week old, so
   * somebody who keeps coming back is never asked to sign in again. Skipped when
   * the response already sets the session cookie (a sign-in, a sign-out, a
   * deletion), which always has the last word.
   */
  app.use("*", async (c, next) => {
    await next();
    const raw = readCookie(c.req.header("cookie"), SESSION_COOKIE);
    if (!raw || c.req.path.startsWith("/ics/") || c.req.path.startsWith("/media/")) return;
    if ((c.res.headers.get("set-cookie") ?? "").includes(`${SESSION_COOKIE}=`)) return;
    const claim = await readSessionClaim(c.env, raw, new Date());
    if (!claim) return;
    const fresh = await renewing(c.env, claim, new Date());
    if (!fresh) return;
    // Only a session that still stands is renewed: a renewal must never revive
    // one that a deletion or a revoked Discord grant has ended.
    if (!(await sessionFrom(c.env, c.req.header("cookie"), new Date()))) return;
    // Asset responses come straight from ASSETS.fetch, whose headers are
    // immutable; a copy takes the cookie.
    c.res = new Response(c.res.body, c.res);
    c.res.headers.append("set-cookie", sessionCookie(fresh));
  });

  app.get("/healthz", (c) => c.json({ ok: true, environment: c.env.ENVIRONMENT }));

  // Uploaded media from kith-cms (a hero, a cover, a sound): the URLs
  // src/cms/content.ts's mediaUrl makes. An upload gets a fresh key, so a copy
  // never changes, and browsers may keep it.
  /** A game's app icon, cut square from its art (src/http/game-apps.ts). */
  app.get("/media/:key/app-icon/:size", (c) => squareIcon(c.env, c.req.raw, c.req.param("key"), c.req.param("size")));
  // The path before the Kith table was drawn on: apps installed then still ask for it.
  app.get("/media/:key/icon/:size", (c) => squareIcon(c.env, c.req.raw, c.req.param("key"), c.req.param("size")));
  /** A game's link preview image, cut to 1200x630 from its art (src/http/social-card.ts). */
  app.get("/media/:key/card", (c) => cardImage(c.env, c.req.raw, c.req.param("key")));

  /** Each game is its own installable app: its manifest, and its pages loaded with it linked. */
  app.route("/games", gameAppRoutes());

  app.get("/media/:key", async (c) => {
    const file = await media(c.env, c.req.param("key"));
    if (!file) return c.text("Not found", 404);
    const out = new Response(file.body, file);
    out.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    out.headers.delete("Set-Cookie");
    return out;
  });

  /**
   * Discord interactions. Signature first, always — Discord probes this
   * endpoint with a bad signature and requires a 401 before it will accept
   * the URL, which is why the Worker has to be deployed before cutover.
   */
  app.post("/interactions", async (c) => {
    const body = await c.req.text();
    const valid = await verifyDiscordRequest(
      c.env.DISCORD_PUBLIC_KEY,
      c.req.header("x-signature-ed25519") ?? null,
      c.req.header("x-signature-timestamp") ?? null,
      body,
    );
    if (!valid) return c.text("invalid request signature", 401);

    const response = await handleInteraction(JSON.parse(body) as Interaction, c.env, {
      origin: new URL(c.req.url).origin,
    });
    return c.json(response);
  });

  /**
   * Console login, Discord OAuth, `identify` scope and nothing else.
   *
   * The `state` is minted here and set as a short-lived cookie; the callback
   * refuses to exchange anything until the two match. Without it, anybody could
   * hand somebody a callback URL carrying their own code and have the victim's
   * browser log in as them.
   */
  /**
   * The ICS feeds. **Registered above the console's session middleware on
   * purpose**: a calendar client cannot log in, and these routes must not
   * require a cookie or read one. The token in the path is the only credential
   * they accept, which is why `users.feed_token` is unique and unguessable.
   *
   * An unknown token and a real token asking for a campaign its holder is not on
   * produce byte-identical empty 404s. A 401 here would confirm which tokens are
   * real to whoever is trying them.
   *
   * Nothing on this path writes anything, and nothing on it logs the token.
   */
  app.get("/ics/:feedToken/all.ics", (c) => ics(c, c.req.param("feedToken")));
  app.get("/ics/:feedToken/campaign/:file", (c) => {
    /**
     * The extension is stripped here rather than written into the pattern.
     *
     * Hono reads `:id.ics` as a parameter *named* `id.ics` whose value is
     * `umbra.ics` — the dot is part of the name and the suffix is not a literal.
     * The phase-0 stub `/ics/:token.ics` had the same shape and the same silent
     * bug; it never mattered, because it answered 501 without reading the
     * parameter.
     */
    const file = c.req.param("file");
    if (!file.endsWith(".ics")) return c.body(null, 404);
    return ics(c, c.req.param("feedToken"), file.slice(0, -".ics".length));
  });
  app.get("/ics/:feedToken/game/:file", async (c) => {
    const file = c.req.param("file");
    if (!file.endsWith(".ics")) return c.body(null, 404);
    const feed = await gameFeedFor(c.env, c.req.param("feedToken"), file.slice(0, -".ics".length));
    if (!feed) return c.body(null, 404);
    const { body, headers } = await icsResponse(c.env, feed, Math.floor(Date.now() / 1000));
    return c.text(body, 200, headers);
  });

  app.get("/console/login", async (c) => {
    // Public on purpose: see src/console/link.ts. The state cookie set here is
    // what the callback checks before a code is worth anything.
    const appFirst = c.req.query("app") === "1";
    // The app page marks its own address `resume=1` once it has launched, so
    // a reload or a trip back to it keeps the sign-in it started (a code may
    // be on its way back to it) rather than opening the app again. Any button
    // press starts afresh.
    const resuming = appFirst && c.req.query("resume") === "1";
    if (resuming && (await sessionFrom(c.env, c.req.header("cookie"), new Date()))) {
      return c.redirect(safeNext(c.req.query("next")) ?? "/console", 302);
    }
    const held = readCookie(c.req.header("cookie"), STATE_COOKIE);
    const reused = resuming && (await readSignedState(c.env, held, new Date())) ? held : undefined;
    const state = reused ?? (await mintSignedState(c.env, new Date()));
    c.header("set-cookie", stateCookie(state));
    // The site passes the page it was on; the slash command's link passes
    // nothing and lands in the organiser console, as it always has.
    const next = safeNext(c.req.query("next"));
    c.header("set-cookie", next ? nextCookie(next) : clear(NEXT_COOKIE), { append: true });
    await track(c.env, "signin.start", {
      persist: false,
      detail: `${next?.includes("signup=") ? "from a signup button" : next ? "from the site" : "from /console"}${appFirst ? ", app first" : ""}`,
    });
    const origin = new URL(c.req.url).origin;
    // The site's buttons ask for the Discord app first (src/console/handoff.ts):
    // on a phone that's where people are already signed in.
    if (appFirst) return c.html(appLaunchPage(appAuthorizeUrls(c.env, origin, state), next ?? "/console", !resuming));
    return c.redirect(authorizeUrl(c.env, origin, state), 302);
  });

  /**
   * The code from a sign-in that finished in another browser, typed back in
   * the one that started it. Its state cookie names the sign-in; the code
   * proves the person in front of it finished it.
   */
  app.post("/console/login/handoff", async (c) => {
    if (c.req.header("origin") !== new URL(c.req.url).origin) return c.text("Forbidden", 403);
    const nonce = await readSignedState(c.env, readCookie(c.req.header("cookie"), STATE_COOKIE), new Date());
    const form = await c.req.parseBody();
    const code = typeof form.code === "string" ? form.code.replace(/\s+/g, "") : "";
    const outcome = nonce ? await redeemHandoff(c.env, nonce, code) : ({ refused: "gone" } as const);
    if ("refused" in outcome) {
      await track(c.env, "signin.failed", { detail: `handoff code ${outcome.refused}` });
      return c.html(
        errorPage(
          outcome.refused === "wrong" ? "That code didn't match" : "That sign-in has run out",
          outcome.refused === "wrong"
            ? "Go back and check the code, or sign in again."
            : "Codes only last a few minutes. Sign in again and you'll get a fresh one.",
        ),
        400,
      );
    }
    await track(c.env, "signin.done", { userId: outcome.userId, detail: "discord, code carried back" });
    c.header("set-cookie", clear(STATE_COOKIE));
    c.header("set-cookie", sessionCookie(await issueSession(c.env, outcome.userId, new Date())), { append: true });
    const next = nextFromCookie(readCookie(c.req.header("cookie"), NEXT_COOKIE));
    c.header("set-cookie", clear(NEXT_COOKIE), { append: true });
    return c.redirect(next ?? "/console", 303);
  });

  /** Whether this browser is signed in now, for the launch page coming back to the front. */
  app.get("/console/login/handoff/status", async (c) => {
    const session = await sessionFrom(c.env, c.req.header("cookie"), new Date());
    c.header("cache-control", "no-store");
    return c.json({ signedIn: Boolean(session) });
  });

  /**
   * Sign in from Discord. `/console` replies, to that person only, with a link
   * carrying a ten-minute token Kith signed for the id Discord told it clicked.
   * Nobody logs in to anything: Discord already knows who they are.
   */
  app.get("/console/login/discord", async (c) => {
    const token = c.req.query("t");
    const userId = await readLoginToken(c.env, token, new Date());
    if (!userId || !token) return c.html(loginLinkPage(undefined), 400);
    const who = await getUser(c.env, userId);
    return c.html(
      loginLinkPage({ token, name: who?.globalName ?? who?.username ?? "you", next: safeNext(c.req.query("next")) }),
    );
  });

  app.post("/console/login/discord", async (c) => {
    // Only from Kith's own page: another site posting a token of its choosing
    // here would sign the visitor in as somebody else.
    if (c.req.header("origin") !== new URL(c.req.url).origin) return c.text("Forbidden", 403);
    const form = await c.req.parseBody();
    const userId = await readLoginToken(c.env, typeof form.t === "string" ? form.t : undefined, new Date());
    if (!userId) return c.html(loginLinkPage(undefined), 400);
    c.header("set-cookie", sessionCookie(await issueSession(c.env, userId, new Date(), "discord")));
    await track(c.env, "signin.done", { userId, detail: "/console link" });
    const who = await getUser(c.env, userId);
    if (who?.username) {
      try {
        await confirmClaimsFor(c.env, {
          id: userId,
          username: who.username,
          global_name: who.globalName,
          avatar: who.avatar,
        });
      } catch (error) {
        console.warn("sign-in: could not confirm interest claims", userId, error);
      }
    }
    return c.redirect(safeNext(typeof form.next === "string" ? form.next : undefined) ?? "/", 303);
  });

  app.get("/console/callback", async (c) => {
    const code = c.req.query("code");
    const returned = c.req.query("state");
    const expected = readCookie(c.req.header("cookie"), STATE_COOKIE);

    // The state check comes first, before the code is worth anything. One
    // response for every way this can fail: saying which half was wrong tells
    // somebody guessing which half to keep.
    // Pressed Cancel on Discord's page (or Discord refused): back to the page
    // they came from, which offers another way in. Only for this browser's own
    // state, so nobody can bounce somebody else around with a crafted link.
    if (!code && returned && expected && returned === expected && c.req.query("error")) {
      await track(c.env, "signin.cancelled", { detail: c.req.query("error") ?? null });
      const next = nextFromCookie(readCookie(c.req.header("cookie"), NEXT_COOKIE)) ?? "/";
      c.header("set-cookie", clear(STATE_COOKIE));
      c.header("set-cookie", clear(NEXT_COOKIE), { append: true });
      return c.redirect(withQuery(next, "signin", "cancelled"), 302);
    }

    // Discord brought them back to a different browser from the one they
    // started in (its app opens the default browser). The state is still
    // Kith's and fresh, so finish with Discord and show a code to carry back;
    // this browser itself is not signed in.
    if (code && returned && (!expected || returned !== expected)) {
      const nonce = await readSignedState(c.env, returned, new Date());
      if (nonce) {
        try {
          const origin = new URL(c.req.url).origin;
          const pair = await exchangeCode(c.env, origin, code);
          const user = await identify(pair.accessToken);
          await storeTokens(c.env, user, pair);
          const shown = await startHandoff(c.env, nonce, user.id, Number(returned.split(".")[1]));
          if (!shown) {
            await track(c.env, "signin.failed", { userId: user.id, detail: "handoff: another account holds this sign-in" });
            return c.html(
              errorPage(
                "Another Discord account finished this sign-in",
                "Go back to Kith and type the code you were shown, or press Sign in there again to start over with this account.",
              ),
              400,
            );
          }
          await confirmClaimsFor(c.env, user).catch((error) => console.warn("could not confirm interest claims", error));
          await track(c.env, "signin.done", { userId: user.id, detail: "discord, in another browser: code shown" });
          return c.html(handoffCodePage(shown, user.global_name ?? user.username));
        } catch (error) {
          console.error("handoff sign-in failed", error);
          await track(c.env, "signin.failed", { detail: `handoff: ${String(error).slice(0, 160)}` });
          return c.html(errorPage("Discord didn't finish that sign-in", "Try signing in again in a moment."), 502);
        }
      }
    }

    if (!code || !returned || !expected || returned !== expected) {
      c.header("set-cookie", clear(STATE_COOKIE));
      return c.html(errorPage("That sign-in didn't check out", "It may have taken too long. Try signing in again."), 400);
    }

    const origin = new URL(c.req.url).origin;
    try {
      const pair = await exchangeCode(c.env, origin, code);
      const user = await identify(pair.accessToken);
      await storeTokens(c.env, user, pair);
      await track(c.env, "signin.done", { userId: user.id, detail: "discord" });
      // Names they left while signed out (an Interested by typed username)
      // are theirs now. Never in the way of the sign-in itself.
      try {
        await confirmClaimsFor(c.env, user);
      } catch (error) {
        console.warn("sign-in: could not confirm interest claims", user.id, error);
      }

      c.header("set-cookie", clear(STATE_COOKIE));
      c.header("set-cookie", sessionCookie(await issueSession(c.env, user.id, new Date())), {
        append: true,
      });
      const next = nextFromCookie(readCookie(c.req.header("cookie"), NEXT_COOKIE));
      c.header("set-cookie", clear(NEXT_COOKIE), { append: true });
      return c.redirect(next ?? "/console", 302);
    } catch (error) {
      console.error("console login failed", error);
      await track(c.env, "signin.failed", { detail: String(error).slice(0, 200) });
      c.header("set-cookie", clear(STATE_COOKIE));
      return c.html(errorPage("Discord didn't finish that sign-in", "Try signing in again in a moment."), 502);
    }
  });

  /**
   * The gate every administering route sits behind.
   *
   * It answers 403 rather than redirecting, because the caller is `fetch` from
   * the SPA and a 302 to Discord would arrive as an opaque CORS failure rather
   * than as "you are not allowed to do that".
   *
   * The role is read fresh, with the bot token, on every request. Nothing is
   * carried in the cookie and nothing is cached, so a role removed in Discord is
   * a permission gone on the next request rather than on the next login.
   */
  /**
   * The site's API. Mounted above the organiser gate, and the gate steps aside
   * for it, because these routes answer everybody and decide what each person
   * sees in `src/hub/visibility.ts`.
   */
  app.route("/api/hub", hubRoutes());

  app.use("/api/*", async (c, next) => {
    if (c.req.path.startsWith("/api/hub/")) return next();
    const session = await sessionFrom(c.env, c.req.header("cookie"), new Date());
    if (!session) return c.json({ error: "Not signed in. Sign in with Discord on the front page." }, 401);

    try {
      if (!(await isOrganiser(c.env, session.userId))) {
        return c.json({ error: "That is an organiser's to do." }, 403);
      }
    } catch (error) {
      // Kith does not know which role administers, so nobody does. A 503 says
      // that plainly rather than answering 403 and sending somebody hunting for
      // a permission they already have.
      if (!(error instanceof NotConfigured)) throw error;
      return c.json({ error: error.message }, 503);
    }

    c.set("userId", session.userId);
    await next();
    return undefined;
  });

  /** Who Kith thinks you are. The first thing the console asks. */
  app.get("/api/me", (c) => c.json({ userId: c.get("userId") }));

  // The read half of the console. Every field comes from D1: a console that read
  // Discord back would be showing a projection as though it were the thing.
  app.get("/api/campaigns", async (c) => c.json({ campaigns: await campaignSummaries(c.env) }));
  app.get("/api/games", async (c) => c.json({ games: await gameSummaries(c.env) }));

  /**
   * The games admin's list: every game with who is holding it.
   *
   * The holders travel with the row so the page can say what a delete would
   * break *before* it is attempted, rather than the organiser finding out
   * afterwards.
   */
  /**
   * The site's words about a table: who may see it, the tagline and pitch, the
   * hero image and the sound its splash page plays. Organisers only, under the
   * gate above; nothing here touches the schedule.
   */
  app.patch("/api/campaigns/:id/listing", async (c) =>
    refusable(c, async () => {
      const found = await updateListing(c.env, "campaign", c.req.param("id"), await c.req.json(), c.get("userId"));
      return found ? c.json({ ok: true }) : c.json({ error: "Kith does not know that campaign." }, 404);
    }),
  );

  app.patch("/api/game-days/:id/listing", async (c) =>
    refusable(c, async () => {
      const found = await updateListing(c.env, "game-day", c.req.param("id"), await c.req.json(), c.get("userId"));
      return found ? c.json({ ok: true }) : c.json({ error: "Kith does not know that game day." }, 404);
    }),
  );

  app.patch("/api/games/:id/catalog", async (c) =>
    refusable(c, async () => {
      const found = await updateCatalogEntry(c.env, c.req.param("id"), await c.req.json(), c.get("userId"));
      return found ? c.json({ ok: true }) : c.json({ error: "Kith does not know that game." }, 404);
    }),
  );

  /**
   * A table's links and knowledge pages. Organisers write them; the site shows
   * each to whoever its own visibility allows.
   */
  app.post("/api/tables/:kind/:id/links", async (c) =>
    refusable(c, async () => {
      const kind = tableKind(c.req.param("kind"));
      if (!kind || !(await tableExists(c.env, kind, c.req.param("id")))) return c.json({ error: "No such table." }, 404);
      const id = await addLink(c.env, kind, c.req.param("id"), await c.req.json(), c.get("userId"));
      return c.json({ id }, 201);
    }),
  );

  app.delete("/api/links/:id", async (c) =>
    (await removeLink(c.env, c.req.param("id"), c.get("userId")))
      ? c.json({ ok: true })
      : c.json({ error: "Kith does not know that link." }, 404),
  );

  app.put("/api/tables/:kind/:id/pages/:slug", async (c) =>
    refusable(c, async () => {
      const kind = tableKind(c.req.param("kind"));
      if (!kind || !(await tableExists(c.env, kind, c.req.param("id")))) return c.json({ error: "No such table." }, 404);
      await putPage(c.env, kind, c.req.param("id"), c.req.param("slug"), await c.req.json(), c.get("userId"));
      return c.json({ ok: true });
    }),
  );

  app.delete("/api/tables/:kind/:id/pages/:slug", async (c) => {
    const kind = tableKind(c.req.param("kind"));
    if (!kind) return c.json({ error: "No such table." }, 404);
    return (await removePage(c.env, kind, c.req.param("id"), c.req.param("slug"), c.get("userId")))
      ? c.json({ ok: true })
      : c.json({ error: "Kith does not know that page." }, 404);
  });

  app.get("/api/games/usage", async (c) => c.json({ games: await gameRows(c.env) }));

  /**
   * The settings page's fields: every key something in the Worker already reads,
   * with its value, its default, and what changing it costs.
   */
  app.get("/api/settings", async (c) => c.json({ settings: await settingsView(c.env) }));

  app.put("/api/settings/:key{.+}", async (c) =>
    refusable(c, async () => {
      const { value } = (await c.req.json()) as { value?: unknown };
      await putSetting(c.env, c.req.param("key"), value, c.get("userId"));
      return c.json({ ok: true });
    }),
  );
  app.get("/api/game-days", async (c) => c.json({ gameDays: await gameDaySummaries(c.env) }));

  /**
   * What is on, between these two moments.
   *
   * The window is the caller's to choose, half-open, so the month grid can ask
   * for a month that has already been. The default is the fortnight ahead, which
   * is what the agenda opens on.
   *
   * The envelope is `{ asOf, rows }` and every page of the console reuses it:
   * the console carries the same as-of line the Discord posts do, because what
   * it shows is a reading and the reader should know when of.
   */
  app.get("/api/agenda", async (c) => {
    const asOf = new Date();
    const fortnight = windowAround(asOf, 14);
    const from = Number(c.req.query("from") ?? fortnight.from);
    const to = Number(c.req.query("to") ?? fortnight.to);

    // A window that is not a window is a 400 rather than a silent full scan.
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      return c.json({ error: "from and to are unix seconds, and to comes after from" }, 400);
    }

    // The guild's zone, not the server's and not the reader's: the day a
    // session falls on is a fact about the table, and two people in two zones
    // must not see it on different days.
    const timeZone = await settingOr<string>(
      c.env,
      SETTING_KEYS.timezone,
      SETTING_DEFAULTS[SETTING_KEYS.timezone],
    );

    return c.json(await agendaBetween(c.env, from, to, asOf, timeZone));
  });

  /**
   * The write half. Each route is a thin wrapper over the domain function that
   * does the work — the console is a caller, not a second implementation, which
   * is what keeps "every write lands in audit_log" true rather than hopeful.
   */
  app.post("/api/campaigns", async (c) =>
    refusable(c, async () => {
      const id = await createCampaign(c.env, await c.req.json(), c.get("userId"));
      return c.json({ id }, 201);
    }),
  );

  app.patch("/api/campaigns/:id", async (c) =>
    refusable(c, async () => {
      await updateCampaign(c.env, c.req.param("id"), await c.req.json(), c.get("userId"));
      return c.json({ ok: true });
    }),
  );

  /**
   * One session, for the rail beside the agenda. Read-only, and it calls nothing
   * outward: the links are URLs assembled from ids and the sync state is what
   * `calendar_links` says.
   */
  app.get("/api/sessions/:id", async (c) => {
    const detail = await sessionDetail(c.env, c.req.param("id"));
    return detail ? c.json(detail) : c.json({ error: "Kith does not know that session." }, 404);
  });

  /**
   * One campaign's plan: where it is, where it may go, what it runs on, who is
   * on it, and what is coming.
   *
   * `asOf` is returned with the answer rather than left implicit, the same
   * envelope the agenda uses. The page is a reading, and the reader should know
   * when of.
   */
  app.get("/api/campaigns/:id/page", async (c) => {
    const asOf = new Date();
    const page = await campaignPage(c.env, c.req.param("id"), asOf);
    return page
      ? c.json({ asOf: Math.floor(asOf.getTime() / 1000), campaign: page })
      : c.json({ error: "Kith does not know that campaign." }, 404);
  });

  /**
   * The three writes #43 asks for, each a thin wrapper over the domain function
   * the bot calls. Opening a poll is #36's path invoked from a different
   * surface, not a second implementation of it.
   */
  app.post("/api/sessions/:id/poll", async (c) =>
    refusable(c, async () => {
      const body = (await c.req.json()) as Record<string, unknown>;
      const result = await openPollFromConsole(
        c.env,
        { ...body, targetSessionId: c.req.param("id") },
        c.get("userId"),
      );
      return result.ok
        ? c.json({ id: result.pollId }, 201)
        : c.json({ error: result.error }, result.status);
    }),
  );

  app.post("/api/sessions/:id/lock", async (c) =>
    refusable(c, async () => {
      const outcome = await lockSession(c.env, c.req.param("id"), c.get("userId"));
      return outcome === "no-session"
        ? c.json({ error: "Kith does not know that session." }, 404)
        : outcome === "too-late"
          ? c.json({ error: "That session is over, or already off." }, 400)
          : c.json({ outcome });
    }),
  );

  /**
   * The second door on to one writer.
   *
   * `writeRecap` **unchanged** — the same permission check, the same
   * normalisation, the same row, the same post into the thread. A console recap
   * that landed in D1 and never reached the thread would be the failure this
   * phase is least likely to notice, and the only way to be sure of it is for
   * there to be nothing here that could diverge.
   */
  app.post("/api/sessions/:id/recap", async (c) =>
    refusable(c, async () => {
      const body = (await c.req.json()) as { body?: unknown };
      const outcome = await writeRecap(c.env, {
        sessionId: c.req.param("id"),
        authorId: c.get("userId"),
        body: typeof body.body === "string" ? body.body : "",
      });

      switch (outcome.outcome) {
        case "written":
          return c.json({ body: outcome.body }, 201);
        case "nothing-written":
          return c.json({ error: "Nothing to write down." }, 400);
        case "no-session":
          return c.json({ error: "Kith does not know that session." }, 404);
        case "nobody-running-it":
          return c.json({ error: "Nobody is down as running that day." }, 403);
        default:
          return c.json({ error: "Only whoever ran it can write it up." }, 403);
      }
    }),
  );

  app.post("/api/sessions/:id/cancel", async (c) =>
    refusable(c, async () => {
      // `{ played: true }` is "it never happened": a session already marked
      // played that was in fact called off. No notice; the register is wiped.
      const body = (await c.req.json().catch(() => ({}))) as { played?: boolean };
      if (body.played === true) {
        const after = await cancelPlayed(c.env, c.req.param("id"), c.get("userId"));
        return after === "no-session"
          ? c.json({ error: "Kith does not know that session." }, 404)
          : after === "not-played"
            ? c.json({ error: "That session hasn't been played." }, 400)
            : c.json({ outcome: after });
      }
      const outcome = await cancelSession(c.env, c.req.param("id"), c.get("userId"));
      return outcome === "no-session"
        ? c.json({ error: "Kith does not know that session." }, 404)
        : outcome === "too-late"
          ? c.json({ error: "That session has already been played." }, 400)
          : c.json({ outcome });
    }),
  );

  /**
   * One campaign's record: what it has played, and the flake memory counted from
   * exactly those rows.
   *
   * A second route rather than more of `/page`, because it is a different query
   * with a different failure mode — and because a page that has to hold the plan
   * and the record at once is a page where neither is legible.
   */
  /**
   * The two stats views, both behind the console session like every other
   * `/api/*` route.
   *
   * Read-only in the strict sense: no write, no queue message, no Discord call.
   * #47's third checkbox says nothing here posts to Discord, and these are
   * exactly the routes a weekly summary post would later be hung off — so the
   * absence is tested rather than assumed.
   */
  app.get("/api/campaigns/:id/stats", async (c) =>
    c.json(await campaignStats(c.env, c.req.param("id"))),
  );

  app.get("/api/game-days/stats", async (c) => c.json(await gameDayStats(c.env)));

  app.get("/api/campaigns/:id/history", async (c) =>
    c.json(await campaignHistory(c.env, c.req.param("id"))),
  );

  /**
   * A campaign's open date polls, and its auto-resolve flag.
   *
   * Read-only. The toggle is written through `PATCH /api/campaigns/:id` like
   * every other campaign field, so there is one write path into `audit_log` and
   * not two — and canonising is not here at all: that is an organiser-only
   * button on the poll post, and a second way to reach the same decision is a
   * decision made twice.
   */
  app.get("/api/campaigns/:id/polls", async (c) =>
    c.json(await campaignPolls(c.env, c.req.param("id"))),
  );

  /**
   * One game day: who holds a seat, who is behind them, and — separately — who
   * was on the register for the session the day owns.
   *
   * Two lists, never merged. Signups attach to the day and attendance attaches
   * to the session, and a page that showed one roster would imply a signup is an
   * intent.
   */
  app.get("/api/game-days/:id/page", async (c) => {
    const page = await gameDayPage(c.env, c.req.param("id"));
    return page ? c.json(page) : c.json({ error: "Kith does not know that day." }, 404);
  });

  /**
   * A month, as the grid draws it.
   *
   * The same window query the agenda uses, with the bounds set to the six weeks
   * the grid shows rather than to the month proper — a grid that asked for the
   * month would render the leading and trailing cells empty and be quietly
   * wrong about the last week of March.
   */
  app.get("/api/month/:year/:month", async (c) => {
    const year = Number(c.req.param("year"));
    const month = Number(c.req.param("month"));
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      return c.json({ error: "A month is a year and a number from 1 to 12." }, 400);
    }
    return c.json(await monthGrid(c.env, year, month, new Date()));
  });

  /**
   * Who changed what. Read-only, newest first, keyset-paginated.
   *
   * The gate is the `/api/*` organiser check above, asked once for the request.
   * Nothing below re-decides it per row: a gate asked once is a gate; a gate
   * asked per row is a filter, and a filter with a bug shows one row too many.
   */
  app.get("/api/audit", async (c) =>
    c.json(
      await auditPage(c.env, {
        actorUserId: c.req.query("actor"),
        targetType: c.req.query("targetType"),
        targetId: c.req.query("targetId"),
        cursor: c.req.query("cursor"),
        ...(c.req.query("limit") ? { limit: Number(c.req.query("limit")) } : {}),
      }),
    ),
  );

  app.get("/api/audit/actors", async (c) => c.json({ actors: await auditActors(c.env) }));

  /** The Sign-ups panel: where people get stuck on the way in (src/obs/funnel.ts). */
  app.get("/api/funnel", async (c) => c.json({ ...(await funnelView(c.env)), pages: await viewsByPage(c.env) }));

  /**
   * The door: people who signed up from the site and aren't in the server.
   * The console's half of the approvals post's buttons, calling the same
   * functions (src/hub/server-door.ts).
   */
  app.get("/api/door", async (c) => c.json({ asOf: Math.floor(Date.now() / 1000), rows: await doorRows(c.env) }));

  app.post("/api/door/:userId/:answer", async (c) => {
    const answer = c.req.param("answer");
    if (answer !== "let-in" && answer !== "turn-away") return c.json({ error: "Answer let-in or turn-away." }, 404);
    const userId = c.req.param("userId");
    const decision =
      answer === "let-in"
        ? await letIn(c.env, userId, c.get("userId"))
        : await turnAway(c.env, userId, c.get("userId"));
    if (decision.outcome === "no-such-request") return c.json({ error: "Nobody by that id is waiting." }, 404);
    if (decision.outcome === "no-invite") return c.json({ error: decision.reason }, 400);
    if (decision.outcome === "already-joined") return c.json({ error: "They're already in the server." }, 400);
    return c.json({ decision });
  });

  /**
   * The suggestion box and the stop signs, every game's, newest first
   * (src/hub/safety.ts). An anonymous suggestion comes back with no author
   * because none was ever stored.
   */
  app.get("/api/suggestions", async (c) => c.json({ suggestions: await suggestionRows(c.env) }));

  app.post("/api/suggestions/:id/:mark", async (c) => {
    const mark = c.req.param("mark");
    if (mark !== "read" && mark !== "unread") return c.json({ error: "Mark it read or unread." }, 404);
    const found = await markSuggestion(c.env, c.req.param("id"), mark === "read", c.get("userId"));
    return found ? c.json({ ok: true }) : c.json({ error: "No such suggestion." }, 404);
  });

  app.get("/api/stop-signs", async (c) => c.json({ stopSigns: await stopSignRows(c.env) }));

  app.get("/api/campaigns/:id/roster", async (c) =>
    c.json({ roster: await rosterRows(c.env, c.req.param("id")) }),
  );

  app.put("/api/campaigns/:id/members", async (c) =>
    refusable(c, async () => {
      await putMember(c.env, c.req.param("id"), await c.req.json(), c.get("userId"));
      return c.json({ ok: true });
    }),
  );

  app.delete("/api/campaigns/:id/members/:userId", async (c) =>
    refusable(c, async () => {
      await removeMember(c.env, c.req.param("id"), c.req.param("userId"), c.get("userId"));
      return c.json({ ok: true });
    }),
  );

  app.delete("/api/games/:id", async (c) =>
    refusable(c, async () => {
      await deleteGame(c.env, c.req.param("id"), c.get("userId"));
      return c.json({ ok: true });
    }),
  );

  app.put("/api/games/:id?", async (c) =>
    refusable(c, async () => {
      const id = await putGame(c.env, c.req.param("id"), await c.req.json(), c.get("userId"));
      return c.json({ id });
    }),
  );

  /**
   * Opening a date poll for the whole server.
   *
   * A console page rather than a fifth command, which is the rule this phase
   * keeps testing: if opening a poll seems to want its own command, that is the
   * console needing a page — and this is the page. It sits behind the same
   * `/api/*` gate as everything else here, so an unauthenticated post is a 401
   * before it reaches any of this.
   */
  app.post("/api/polls", async (c) =>
    refusable(c, async () => {
      const result = await openPollFromConsole(c.env, await c.req.json(), c.get("userId"));
      return result.ok
        ? c.json({ id: result.pollId }, 201)
        : c.json({ error: result.error }, result.status);
    }),
  );

  /**
   * Opening seating on a day, locking it, calling it off.
   *
   * A console page rather than a fifth command — the rule the phase keeps
   * testing. Opening seating is the one that does real work: it mints the day's
   * session and arms the jobs that put it on a calendar, and `transition` is
   * where all of that lives. This route reads a state and hands over.
   */
  app.post("/api/game-days/:id/transition", async (c) =>
    refusable(c, async () => {
      const { to } = (await c.req.json()) as { to?: GameDayState };
      if (!to) return c.json({ error: "which state?" }, 400);

      try {
        return c.json(await transitionGameDay(c.env, c.req.param("id"), to, c.get("userId")));
      } catch (error) {
        // An illegal move is the domain saying no to what was asked — a sentence
        // meant to be read, not a failure to log.
        if (error instanceof IllegalDayTransition) {
          return c.json({ error: error.message }, 400);
        }
        throw error;
      }
    }),
  );

  app.post("/api/campaigns/:id/transition", async (c) =>
    refusable(c, async () => {
      const { to } = (await c.req.json()) as { to?: CampaignState };
      if (!to) return c.json({ error: "which state?" }, 400);

      const result = await transition(c.env, c.req.param("id"), to, c.get("userId"));
      return c.json(result);
    }),
  );

  /** Logging out is forgetting the cookie. The token pair is dropped with it. */
  /**
   * Delete my data.
   *
   * **Not under `/api/*`.** That gate is the organiser check, and this is the
   * one console action that belongs to everybody: a person who has never been
   * given a role still has data Kith holds, and Discord's terms are about them.
   * So it takes the session cookie and asks nothing else of it.
   *
   * The deleted id is `session.userId` and comes from nowhere else. **The body
   * is not read at all** — an endpoint that accepts an id is an endpoint that
   * erases someone else's data, which is precisely why phase 0 left `DELETE /me`
   * at 405 rather than implementing it.
   *
   * No new deletion code: `deleteUserData` has been the one place since phase 0,
   * and every phase that adds a user-keyed table adds its own delete and its own
   * count there. Phase 6 adds none.
   */
  app.post("/console/me/delete", async (c) => {
    const session = await sessionFrom(c.env, c.req.header("cookie"), new Date());
    if (!session) return c.json({ error: "Not signed in. Sign in with Discord on the front page." }, 401);

    const receipt = await deleteUserData(c.env, session.userId);
    // The cookie goes with the row it authenticated. Leaving it set would mean a
    // console that greets somebody it no longer holds anything about.
    c.header("set-cookie", clear(SESSION_COOKIE));
    return c.json({ receipt, said: describeReceipt(receipt) });
  });

  /**
   * The holder's own feed URLs, and the rotate.
   *
   * **Not under `/api/*`**: these are everybody's feeds, not an organiser's
   * page. The id comes off the session cookie and never off the query string — a
   * panel that took an id would be a panel that shows somebody else's
   * credentials.
   */
  app.get("/console/me/feeds", async (c) => {
    const session = await sessionFrom(c.env, c.req.header("cookie"), new Date());
    if (!session) return c.json({ error: "Not signed in. Sign in with Discord on the front page." }, 401);

    // The request's own origin, so a copied URL works on the environment it was
    // copied from. A hardcoded host is wrong everywhere but one place, and the
    // person copying it has no way to tell.
    const panel = await feedsPanel(c.env, session.userId, new URL(c.req.url).origin);
    return panel ? c.json(panel) : c.json({ error: "Kith does not know you yet." }, 404);
  });

  app.post("/console/me/feeds/rotate", async (c) => {
    const session = await sessionFrom(c.env, c.req.header("cookie"), new Date());
    if (!session) return c.json({ error: "Not signed in. Sign in with Discord on the front page." }, 401);

    const rotated = await rotateFeedToken(c.env, session.userId);
    if (!rotated) return c.json({ error: "Kith does not know you yet." }, 404);

    // The panel is re-read rather than the new token returned on its own: what
    // somebody needs is the URLs, and handing back a bare credential invites it
    // into a paste buffer that outlives the tab.
    const panel = await feedsPanel(c.env, session.userId, new URL(c.req.url).origin);
    return c.json(panel);
  });

  app.post("/console/logout", (c) => {
    c.header("set-cookie", clear(SESSION_COOKIE));
    return c.redirect("/", 302);
  });

  // Per-campaign ICS feeds. Calendar clients cannot do OAuth, so the token in
  // the path is the only credential — it must be unguessable.


  /**
   * Discord's terms require a stated privacy policy and a delete-my-data path.
   * The policy is a page; the delete path is a button on `/console`, because
   * Discord is the only identity Kith has — an unauthenticated HTTP DELETE
   * would be a way to erase someone else's data.
   */
  app.get("/privacy", (c) => c.env.ASSETS.fetch(new Request(new URL("/privacy.html", c.req.url), c.req.raw)));
  app.delete("/me", (c) =>
    c.json({ error: "Run /console in Discord and choose “Delete my data”." }, 405),
  );

  /**
   * Google's push. **Above the asset fallback**, or it would be a 404 served
   * from `public/`.
   *
   * The body is never read. Google's push has none, and the day it does it is
   * still a signal rather than data: what changed is whatever the list call
   * says changed, never whatever arrived in a request anybody can send.
   *
   * A push that does not match the stored channel is **404, not 401**. A 401
   * confirms the channel exists to whoever guessed the URL, and the channel id
   * and token are the only things standing between a stranger and the ability
   * to make Kith call Google.
   *
   * Nothing here reaches Google. A flood of pushes costs one D1 insert each and
   * cannot become a flood of API calls — the insert collapses by minute, so a
   * single drag in Google, which produces a burst, becomes one sync.
   */
  app.post("/google/notifications", async (c) => {
    const channelId = c.req.header("x-goog-channel-id");
    const token = c.req.header("x-goog-channel-token");
    const watch = await storedWatch(c.env);

    if (!watch || !channelId || channelId !== watch.channelId || token !== watch.token) {
      return c.body(null, 404);
    }

    // The handshake Google sends when a channel opens. Acked and ignored: there
    // is nothing to sync yet, and syncing on it would list the whole calendar
    // every time a channel is renewed.
    if (c.req.header("x-goog-resource-state") === "sync") return c.body(null, 200);

    await armSync(c.env);
    return c.body(null, 200);
  });

  // Console SPA and anything else static.
  app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

  return app;
}

/**
 * A refused write is a sentence, not a stack trace. `InvalidCampaign` and
 * `IllegalTransition` are both the domain saying no to something a person asked
 * for, so they are 400s carrying the reason — anything else is a fault and stays
 * a 500, because a bug dressed up as a polite refusal is a bug nobody finds.
 */
/**
 * One feed, or an empty 404.
 *
 * The 404 carries no body and no reason. Both the "no such token" and the "not
 * your campaign" paths reach it, and they have to be indistinguishable.
 */
async function ics(
  c: {
    env: Env;
    body: (body: null, status: 404) => Response;
    text: (text: string, status: 200, headers: Record<string, string>) => Response;
  },
  feedToken: string,
  campaignId?: string,
): Promise<Response> {
  const feed = await feedFor(c.env, feedToken, campaignId);
  if (!feed) return c.body(null, 404);

  const { body, headers } = await icsResponse(c.env, feed, Math.floor(Date.now() / 1000));
  return c.text(body, 200, headers);
}

function tableKind(raw: string): "campaign" | "game-day" | undefined {
  return raw === "campaign" || raw === "game-day" ? raw : undefined;
}

async function refusable(
  c: { json: (body: unknown, status?: 200 | 201 | 400) => Response },
  work: () => Promise<Response>,
): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof InvalidCampaign ||
      error instanceof IllegalTransition ||
      error instanceof InvalidGame ||
      error instanceof InvalidSetting ||
      error instanceof InvalidListing ||
      error instanceof InvalidKnowledge
    ) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }
}
