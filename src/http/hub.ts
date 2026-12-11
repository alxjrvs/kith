import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import { sessionFrom } from "../console/session.ts";
import { canAct } from "../hub/visibility.ts";
import { HOME_CIRCLE } from "../circles/index.ts";
import { personFrom } from "../hub/people.ts";
import { ANONYMOUS, type Viewer } from "../hub/visibility.ts";
import { listingFor, openListings } from "../hub/listings.ts";
import { catalog } from "../hub/catalog.ts";
import { gamesFor, homeBase } from "../hub/home-base.ts";
import { publicCampaigns } from "../hub/public-campaigns.ts";
import { agendaFor } from "../hub/agenda.ts";
import { isMemberOf } from "../hub/membership.ts";
import { linksFor, pageFor, pagesFor } from "../hub/knowledge.ts";
import { joinForming, leaveForming } from "../campaigns/forming-signup.ts";
import { loadProjectionTarget } from "../projection/target.ts";
import { takesIntent } from "../sessions/lifecycle.ts";
import type { InteractionUser } from "../discord/types.ts";
import { cmsSections, toMarkdown } from "../cms/content.ts";
import { atTheDoor, checkLater, isProvisional, serverStatusFor } from "../hub/server-door.ts";
import { roleJob } from "../hub/game-role.ts";
import { addClaim, normaliseUsername } from "../hub/interest-claims.ts";
import { campaignTarget, dayTarget, track } from "../obs/funnel.ts";
import { countView } from "../obs/views.ts";
import { rearm } from "../jobs/arm.ts";
import { SUGGESTION_MAX, gameFor, leaveSuggestion, pressStopSign } from "../hub/safety.ts";
import { SESSION_TITLE_MAX, nameSession } from "../sessions/title.ts";
import { InvalidCharacter, characterFrom, putOwnCharacter } from "../hub/characters.ts";

/**
 * `/api/hub/*`: the site's API, for everybody.
 *
 * The rest of `/api/*` is the organiser console and sits behind the organiser
 * gate. These routes do not: reads answer anybody and filter by
 * `src/hub/visibility.ts`; writes need a signed-in person and act only as them.
 * The id always comes off the session cookie, never off the request.
 *
 * Writes are refused unless they come from this origin. SameSite=Lax is not
 * enough on its own, because a sibling subdomain of the same site is
 * "same-site" and gets the cookie sent. So a write needs a content type of
 * exactly `application/json` (which no page can send cross-origin without a
 * preflight this origin never answers), and, when the browser says where the
 * request came from, it has to say this origin.
 */
type HubEnv = { Bindings: Env; Variables: { viewer: Viewer } };

export function hubRoutes() {
  const hub = new Hono<HubEnv>();

  hub.use("*", async (c, next) => {
    c.set("viewer", await viewerOf(c.env, c.req.header("cookie")));
    await next();
  });

  hub.get("/me", async (c) => {
    const viewer = c.get("viewer");
    if (!viewer.userId) return c.json({ signedIn: false });
    const user = await userRow(c.env, viewer.userId);
    if (!user) return c.json({ signedIn: false });
    return c.json({
      signedIn: true,
      user: personFrom(user),
      organiser: viewer.organiser,
      // Whether they're in the Kith server, and their invite once let in.
      ...(await serverStatusFor(c.env, viewer.userId)),
    });
  });

  /**
   * One page opened (src/obs/views.ts). The site sends it when a public page
   * opens. Counted only for a page this viewer may see, so a made-up page
   * counts for nothing. Somebody determined can still inflate a real page's
   * count by hand; these are a rough guide, not a ledger. Always 204: a count never gets in anybody's way.
   */
  hub.post("/view", async (c) => {
    // Stricter than sameOrigin: a request with no Origin at all (a script) counts for nothing.
    if (c.req.header("origin") !== new URL(c.req.url).origin || !sameOrigin(c)) return c.body(null, 204);
    const input = await body(c);
    const viewer = c.get("viewer");
    const target = await viewTarget(c.env, input, viewer);
    if (target) await countView(c.env, target, Boolean(viewer.userId));
    return c.body(null, 204);
  });

  hub.get("/listings", async (c) =>
    c.json({ asOf: unixNow(), listings: await openListings(c.env, c.get("viewer")) }),
  );

  hub.get("/listings/:kind/:id", async (c) => {
    const kind = c.req.param("kind");
    if (kind !== "campaign" && kind !== "game-day") return c.json({ error: "No such listing." }, 404);
    const listing = await listingFor(c.env, kind, c.req.param("id"), c.get("viewer"));
    // Not there and not yours to see are the same answer, so a guess learns nothing.
    return listing
      ? c.json({ asOf: unixNow(), listing })
      : c.json({ error: "Kith has no listing here, or it is not public." }, 404);
  });

  /**
   * A table's own page: the listing, its links and its knowledge pages. The
   * table's visibility gates the lot; each link and page is then checked
   * against its own.
   */
  hub.get("/tables/:kind/:id", async (c) => {
    const kind = c.req.param("kind");
    if (kind !== "campaign" && kind !== "game-day") return c.json({ error: "No such table." }, 404);
    const id = c.req.param("id");
    const viewer = c.get("viewer");
    const listing = await listingFor(c.env, kind, id, viewer);
    if (!listing) return c.json({ error: "Kith has no table here, or it is not yours to see." }, 404);
    const member = await isMemberOf(c.env, kind, id, viewer.userId);
    return c.json({
      listing,
      member,
      canEdit: viewer.organiser,
      links: await linksFor(c.env, kind, id, viewer, member),
      pages: await pagesFor(c.env, kind, id, viewer, member),
    });
  });

  hub.get("/tables/:kind/:id/pages/:slug", async (c) => {
    const kind = c.req.param("kind");
    if (kind !== "campaign" && kind !== "game-day") return c.json({ error: "No such page." }, 404);
    const id = c.req.param("id");
    const viewer = c.get("viewer");
    const missing = c.json({ error: "Kith has no page here, or it is not yours to see." }, 404);
    if (!(await listingFor(c.env, kind, id, viewer))) return missing;
    const member = await isMemberOf(c.env, kind, id, viewer.userId);
    const page = await pageFor(c.env, kind, id, c.req.param("slug"), viewer, member);
    return page ? c.json({ page }) : missing;
  });

  hub.get("/games", async (c) => c.json({ games: await catalog(c.env, c.get("viewer")) }));

  /** The site's own copy, written in kith-cms's Site copy (docs/CMS.md), by slug. */
  hub.get("/copy", async (c) => {
    const sections = await cmsSections(c.env);
    const copy = Object.fromEntries(
      Object.values(sections).map((s) => [s.slug, { title: s.title ?? null, kicker: s.kicker ?? null, body: toMarkdown(s.body) || null }]),
    );
    return c.json({ copy });
  });

  /** The hub: one card per game the viewer may see. */
  hub.get("/homes", async (c) => c.json({ asOf: unixNow(), games: await gamesFor(c.env, c.get("viewer")) }));

  /**
   * The campaigns running or signing up, as a stranger sees them, for other
   * sites to list (src/hub/public-campaigns.ts). The same for every caller,
   * whatever cookie it sends, so it may be cached anywhere and read from any
   * origin.
   */
  hub.get("/campaigns", async (c) => {
    const campaigns = await publicCampaigns(c.env, new URL(c.req.url).origin);
    return c.json({ asOf: unixNow(), campaigns }, 200, {
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    });
  });

  /** One game's home base: a campaign's roster and sessions, or a board game's days. */
  hub.get("/homes/:slug", async (c) => {
    const home = await homeBase(c.env, c.req.param("slug"), c.get("viewer"), new URL(c.req.url).origin);
    return home
      ? c.json({ asOf: unixNow(), home })
      : c.json({ error: "Kith has no game here, or it is not yours to see." }, 404);
  });

  hub.get("/agenda", async (c) => {
    const scope = c.req.query("scope") === "public" ? "public" : "mine";
    return c.json(await agendaFor(c.env, c.get("viewer"), scope, new Date()));
  });

  hub.post("/campaigns/:id/signup", async (c) => {
    const actor = await signedInActor(c);
    if (actor instanceof Response) return actor;
    const action = signupAction((await body(c)).action);
    const id = c.req.param("id");

    // Visibility first: a campaign you cannot see is not one you can join.
    const listing = await listingFor(c.env, "campaign", id, c.get("viewer"));
    if (!listing) return c.json({ error: "Kith has no listing here, or it is not public." }, 404);

    if (!action) return c.json({ error: "action is in, interested or out" }, 400);
    if (action !== "out") {
      if (!listing.open) return c.json({ error: "That campaign has stopped taking signups." }, 409);
      const refused = await atTheDoorOrRefusal(c, actor.id);
      if (refused) return refused;
    }
    const outcome =
      action === "out" ? await leaveForming(c.env, id, actor.id) : await joinForming(c.env, id, actor.id, action);
    if (outcome === "not-forming") return c.json({ error: "That campaign has stopped taking signups." }, 409);
    if (outcome === "seated" || outcome === "waitlisted" || outcome === "interested") {
      await track(c.env, "signup.made", { userId: actor.id, target: campaignTarget(id), detail: outcome });
    }
    // Newly signed up and in the server (or not known not to be): the game's
    // role. Somebody waiting at the door gets it when they arrive instead. A
    // repeat click ("unchanged") gives nothing, so a role a GM took off stays off.
    if (
      (outcome === "seated" || outcome === "waitlisted" || outcome === "interested") &&
      !(await isProvisional(c.env, actor.id))
    ) {
      await rearm(db(c.env), [roleJob(actor.id, id)]);
    }
    return c.json({ outcome, listing: await listingFor(c.env, "campaign", id, c.get("viewer")) });
  });

  /**
   * The fallback when somebody falls off Discord sign-in: a typed Discord
   * username, noted as unconfirmed Interested (src/hub/interest-claims.ts).
   * No sign-in needed, so it is only for listings anybody may see.
   */
  hub.post("/:kind{campaigns|game-days}/:id/interest", async (c) => {
    const mediaType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (mediaType !== "application/json") return c.json({ error: "Send JSON." }, 415);
    if (!sameOrigin(c)) return c.json({ error: "That did not come from Kith." }, 403);
    const kind = c.req.param("kind") === "campaigns" ? "campaign" : "game-day";
    const id = c.req.param("id");
    const listing = await listingFor(c.env, kind, id, ANONYMOUS);
    if (!listing) return c.json({ error: "Kith has no listing here, or it is not public." }, 404);
    if (!listing.open) return c.json({ error: "That has stopped taking signups." }, 409);
    const username = normaliseUsername((await body(c)).username);
    if (!username) {
      return c.json({ error: "That doesn't look like a Discord username. It's the name under your display name, like jarvis_42." }, 400);
    }
    const outcome = await addClaim(c.env, kind === "campaign" ? "campaign_forming" : "game_day", id, username);
    if (outcome === "full" || outcome === "busy") {
      // Logged, not written: anybody can ask, and this is the path that stops them writing.
      await track(c.env, "claim.refused", { target: `${kind}:${id}`, detail: outcome, persist: false });
      return c.json({ error: "Kith can't take a name for this right now. Sign in with Discord instead." }, 429);
    }
    return c.json({ ok: true, username });
  });

  hub.post("/game-days/:id/seat", async (c) => {
    const actor = await signedInActor(c);
    if (actor instanceof Response) return actor;
    const action = signupAction((await body(c)).action);
    const id = c.req.param("id");

    const listing = await listingFor(c.env, "game-day", id, c.get("viewer"));
    if (!listing) return c.json({ error: "Kith has no listing here, or it is not public." }, 404);
    if (!listing.open) return c.json({ error: "Seating for that day is closed." }, 409);
    if (!action) return c.json({ error: "action is in, interested or out" }, 400);
    if (action !== "out") {
      const refused = await atTheDoorOrRefusal(c, actor.id);
      if (refused) return refused;
    }

    // Through the day's lock, the same one the Discord buttons use, so a click
    // here and a click there cannot both take the last seat.
    const lock = c.env.SESSION_LOCK.get(c.env.SESSION_LOCK.idFromName(id));
    if (action === "out") await lock.leaveSeat({ gameDayId: id, actor });
    else {
      const before = await daySignup(c.env, id, actor.id);
      await lock.takeSeat({ gameDayId: id, actor, prefer: action });
      const after = await daySignup(c.env, id, actor.id);
      // Only a signup that wasn't there before: a repeat click is not another.
      if (after && after !== "out" && (!before || before === "out")) {
        await track(c.env, "signup.made", { userId: actor.id, target: dayTarget(id), detail: after });
      }
    }
    return c.json({ listing: await listingFor(c.env, "game-day", id, c.get("viewer")) });
  });

  hub.post("/sessions/:id/intent", async (c) => {
    const actor = await signedInActor(c);
    if (actor instanceof Response) return actor;
    const intent = (await body(c)).intent;
    if (intent !== "in" && intent !== "out" && intent !== "maybe") {
      return c.json({ error: "intent is in, out or maybe" }, 400);
    }

    const sessionId = c.req.param("id");
    const target = await loadProjectionTarget(c.env, sessionId);
    if (!target) return c.json({ error: "Kith does not know that session." }, 404);
    if (!(await onTable(c.env, target, actor.id))) {
      return c.json({ error: "That is for the people at that table." }, 403);
    }
    if (!takesIntent(target.session)) {
      return c.json({ error: "That session has stopped taking answers." }, 409);
    }

    // The lock the attendance post's buttons go through: the click here that
    // crosses quorum confirms the session exactly as a click in Discord would.
    const lock = c.env.SESSION_LOCK.get(c.env.SESSION_LOCK.idFromName(sessionId));
    await lock.setIntent({ sessionId, actor, intent });
    return c.json({ ok: true, intent });
  });

  /**
   * Name an episode after it was played. The table's GM or an organiser; the
   * organiser check is fresh, not the site's cached flag.
   */
  hub.patch("/sessions/:id/title", async (c) => {
    const actor = await signedInActor(c);
    if (actor instanceof Response) return actor;
    const input = await body(c);
    // Only an explicit null or "" clears a name; a body without one is a mistake, not a delete.
    if (!("title" in input)) return c.json({ error: "Send a title, or null to clear it." }, 400);
    const outcome = await nameSession(c.env, c.req.param("id"), input.title, actor.id);
    switch (outcome) {
      case "named":
        return c.json({ ok: true });
      case "not-found":
        return c.json({ error: "Kith does not know that session." }, 404);
      case "not-yours":
        return c.json({ error: "Naming a session is for its GM or an organiser." }, 403);
      case "not-yet":
        return c.json({ error: "A session takes a name once it has been played." }, 409);
      case "not-text":
        return c.json({ error: "title is text, or null to clear it." }, 400);
      case "too-long":
        return c.json({ error: `Keep the name under ${SESSION_TITLE_MAX} characters.` }, 400);
    }
  });

  /**
   * The stop sign: a safety tool, like the X-card. The site asks "are you
   * sure" before it sends; this posts the alert naming them in the game's
   * Discord channel and emails the organiser.
   */
  hub.post("/homes/:slug/stop", async (c) => {
    const actor = await signedInActor(c);
    if (actor instanceof Response) return actor;
    const game = await gameFor(c.env, c.req.param("slug"), c.get("viewer"));
    if (!game) return c.json({ error: "Kith has no game here, or it is not yours to see." }, 404);
    return c.json(await pressStopSign(c.env, game, actor.id));
  });

  /** The suggestion box: words for the organiser, with a name or without one. Nothing goes to Discord. */
  hub.post("/homes/:slug/suggestions", async (c) => {
    const actor = await signedInActor(c);
    if (actor instanceof Response) return actor;
    const game = await gameFor(c.env, c.req.param("slug"), c.get("viewer"));
    if (!game) return c.json({ error: "Kith has no game here, or it is not yours to see." }, 404);
    const input = await body(c);
    const text = typeof input.body === "string" ? input.body.trim() : "";
    if (!text) return c.json({ error: "Write something first." }, 400);
    if (text.length > SUGGESTION_MAX) return c.json({ error: `Keep it under ${SUGGESTION_MAX} characters.` }, 400);
    await leaveSuggestion(c.env, game, actor.id, text, input.anonymous === true);
    return c.json({ ok: true });
  });

  /**
   * A player's own character on a campaign: a name, and optionally a link to
   * their sheet and a few words. Only for somebody on its roster as a player,
   * and only ever their own row.
   */
  hub.put("/homes/:slug/character", async (c) => {
    const actor = await signedInActor(c);
    if (actor instanceof Response) return actor;
    const slug = c.req.param("slug");
    const listing = await listingFor(c.env, "campaign", slug, c.get("viewer"));
    if (!listing) return c.json({ error: "Kith has no game here, or it is not yours to see." }, 404);
    let input;
    try {
      input = characterFrom(await body(c));
    } catch (error) {
      if (error instanceof InvalidCharacter) return c.json({ error: error.message }, 400);
      throw error;
    }
    const outcome = await putOwnCharacter(c.env, listing.id, actor.id, input);
    if (outcome === "not-a-player") return c.json({ error: "Only players on this game's roster can add a character." }, 403);
    return c.json({ ok: true });
  });

  return hub;
}

/**
 * The site's organiser flag, remembered for a minute per person.
 *
 * One page load asks the hub three or four things, and each answer would
 * otherwise be a guild-member fetch. The flag here only decides what the site
 * *shows* (hidden listings, edit buttons); every organiser *write* goes through
 * the console's gate, which still reads the role fresh on every request.
 */
const ORGANISER_TTL_MS = 60_000;
const organiserSeen = new Map<string, { value: boolean; until: number }>();

export async function viewerOf(env: Env, cookie: string | undefined): Promise<Viewer> {
  const session = await sessionFrom(env, cookie, new Date());
  if (!session) return ANONYMOUS;
  const seen = organiserSeen.get(session.userId);
  if (seen && seen.until > Date.now()) return { userId: session.userId, organiser: seen.value };

  let organiser = false;
  try {
    organiser = await canAct(env, session.userId, { circleId: HOME_CIRCLE });
    organiserSeen.set(session.userId, { value: organiser, until: Date.now() + ORGANISER_TTL_MS });
  } catch (error) {
    // Discord failing or being slow means "not an organiser" here, not a
    // broken page for everybody.
    console.warn("organiser check failed on the site", error);
  }
  return { userId: session.userId, organiser };
}

/** For tests: forget every remembered organiser flag. */
export function forgetOrganisers(): void {
  organiserSeen.clear();
}

/**
 * The site's answers are In and Interested. `seat` and `waitlist` are the
 * older words for In and still accepted; In on a full table is the waitlist.
 */
function signupAction(raw: unknown): "seat" | "waitlist" | "interested" | "out" | undefined {
  if (raw === "in" || raw === "seat") return "seat";
  if (raw === "waitlist" || raw === "interested" || raw === "out") return raw;
  return undefined;
}

/**
 * Somebody signing up who isn't in the Kith server is asked about, and their
 * signup goes ahead, held for them. Only a "not this time" refuses it.
 */
async function atTheDoorOrRefusal(c: Context<HubEnv>, userId: string): Promise<Response | undefined> {
  let standing;
  try {
    standing = await atTheDoor(c.env, userId);
  } catch (error) {
    // Discord being slow must not cost a member their seat. The signup goes
    // ahead, and a job asks again in a minute; somebody who turns out not to
    // be in the server is asked about then.
    console.warn("server membership check failed; checking again later", error);
    await checkLater(c.env, userId);
    return undefined;
  }
  if (standing === "declined") {
    return c.json({ error: "Kith can't sign you up here, because you haven't been let into the Kith server." }, 403);
  }
  return undefined;
}

async function daySignup(env: Env, gameDayId: string, userId: string): Promise<string | undefined> {
  const row = await db(env)
    .select({ state: schema.signups.state })
    .from(schema.signups)
    .where(
      and(
        eq(schema.signups.targetType, "game_day"),
        eq(schema.signups.targetId, gameDayId),
        eq(schema.signups.userId, userId),
      ),
    )
    .get();
  return row?.state;
}

function userRow(env: Env, userId: string) {
  return db(env).select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
}

/** The signed-in person as the shape the locks take, or the response that refuses. */
async function signedInActor(c: Context<HubEnv>): Promise<InteractionUser | Response> {
  const mediaType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (mediaType !== "application/json") return c.json({ error: "Send JSON." }, 415);
  if (!sameOrigin(c)) return c.json({ error: "That did not come from Kith." }, 403);
  const userId = c.get("viewer").userId;
  if (!userId) return c.json({ error: "Sign in with Discord first." }, 401);
  const user = await userRow(c.env, userId);
  if (!user) return c.json({ error: "Sign in with Discord first." }, 401);
  return { id: user.discordId, username: user.username ?? user.discordId, global_name: user.globalName };
}

function sameOrigin(c: Context<HubEnv>): boolean {
  const fetchSite = c.req.header("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") return false;
  const origin = c.req.header("origin");
  return !origin || origin === new URL(c.req.url).origin;
}

async function body(c: Context<HubEnv>): Promise<Record<string, unknown>> {
  try {
    const parsed = (await c.req.json()) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** On the roster of the session's campaign, or holding a seat at (or hosting) its game day. */
async function onTable(
  env: Env,
  target: NonNullable<Awaited<ReturnType<typeof loadProjectionTarget>>>,
  userId: string,
): Promise<boolean> {
  const d = db(env);
  if (target.campaign) {
    const member = await d
      .select({ userId: schema.campaignMembers.userId })
      .from(schema.campaignMembers)
      .where(eq(schema.campaignMembers.campaignId, target.campaign.id))
      .all();
    return member.some((m) => m.userId === userId);
  }
  if (target.gameDay) {
    if (target.gameDay.hostUserId === userId) return true;
    const seats = await d
      .select({ userId: schema.signups.userId, state: schema.signups.state, type: schema.signups.targetType })
      .from(schema.signups)
      .where(eq(schema.signups.targetId, target.gameDay.id))
      .all();
    return seats.some((s) => s.type === "game_day" && s.userId === userId && s.state === "in");
  }
  return false;
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * What a view is of, as `page_views` names it, or undefined for a page this
 * viewer can't see. Test games are never counted (AGENTS.md: they never reach
 * prod), so an organiser trying one out doesn't show up as a visit.
 */
async function viewTarget(env: Env, input: Record<string, unknown>, viewer: Viewer): Promise<string | undefined> {
  const id = typeof input.id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(input.id) ? input.id : undefined;
  switch (input.page) {
    case "front":
      return "front";
    case "game": {
      if (!id) return undefined;
      const game = await gameFor(env, id, viewer);
      if (!game || game.staging) return undefined;
      return game.kind === "campaign" ? campaignTarget(id) : `game:${id}`;
    }
    case "game-day": {
      if (!id || !(await listingFor(env, "game-day", id, viewer))) return undefined;
      const row = await db(env)
        .select({ staging: schema.games.staging })
        .from(schema.gameDays)
        .leftJoin(schema.games, eq(schema.gameDays.gameId, schema.games.id))
        .where(eq(schema.gameDays.id, id))
        .get();
      return row && row.staging !== 1 ? dayTarget(id) : undefined;
    }
    default:
      return undefined;
  }
}
