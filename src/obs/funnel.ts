import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import { personFrom, type Person } from "../hub/people.ts";

/**
 * Every step on the way in, written down (funnel_events) and logged as one
 * JSON line, so Workers Logs can be searched for `"funnel"` too.
 *
 * Tracking never gets in the way of the thing it tracks: it swallows its own
 * failures, and says so in the log.
 */
export type Step =
  | "signin.start"
  | "signin.cancelled"
  | "signin.failed"
  | "signin.done"
  | "signup.made"
  | "door.let-in"
  | "door.asked"
  | "door.turned-away"
  | "door.invite-revoke-failed"
  | "door.joined"
  | "role.given"
  | "role.failed"
  | "claim.noted"
  | "claim.refused"
  | "claim.confirmed";

export async function track(
  env: Env,
  step: Step,
  {
    userId = null,
    target = null,
    detail = null,
    persist = true,
  }: { userId?: string | null; target?: string | null; detail?: string | null; persist?: boolean } = {},
): Promise<void> {
  console.log(JSON.stringify({ funnel: step, userId, target, detail }));
  // Anything a stranger (or a crawler) can cause by asking is logged only, so
  // nobody can fill the table by asking.
  if (!persist) return;
  try {
    await db(env).insert(schema.funnelEvents).values({ id: crypto.randomUUID(), step, userId, target, detail });
  } catch (error) {
    console.warn("funnel: could not record", step, error);
  }
}

/** Keep 90 days. Run by the clock (the drain tick), not by anybody reading. */
export async function pruneFunnel(env: Env, now = Math.floor(Date.now() / 1000)): Promise<void> {
  await db(env).delete(schema.funnelEvents).where(lt(schema.funnelEvents.at, now - KEEP_SECONDS));
}

export function campaignTarget(id: string): string {
  return `campaign:${id}`;
}
export function dayTarget(id: string): string {
  return `game-day:${id}`;
}

const KEEP_SECONDS = 90 * 86_400;
const WINDOW_SECONDS = 30 * 86_400;
/** Let in this long ago and still not in the server: worth a look. */
const STUCK_AFTER_SECONDS = 2 * 86_400;

export interface FunnelView {
  /** Step counts over the last 30 days, in the order people meet them. */
  counts: Array<{ step: string; n: number }>;
  /** Let in, invite shown, not in the server two days on. */
  notJoined: Array<{ person: Person; letInAt: number | null; inviteExpiresAt: number | null }>;
  /** Things that went wrong lately: a role Kith couldn't give, an invite it couldn't revoke. */
  failures: Array<{ at: number; step: string; person: Person | null; target: string | null; detail: string | null }>;
  /** Typed names nobody has signed in as yet. */
  unconfirmed: Array<{ username: string; target: string; at: number }>;
}

const ORDER: Step[] = [
  "signin.cancelled",
  "signin.failed",
  "signin.done",
  "signup.made",
  "door.let-in",
  "door.asked",
  "door.joined",
  "role.given",
  "role.failed",
  "door.turned-away",
  "door.invite-revoke-failed",
  "claim.noted",
  "claim.confirmed",
];

export async function funnelView(env: Env, now = Math.floor(Date.now() / 1000)): Promise<FunnelView> {
  const d = db(env);

  const rows = await d
    .select({ step: schema.funnelEvents.step, n: sql<number>`count(*)` })
    .from(schema.funnelEvents)
    .where(gte(schema.funnelEvents.at, now - WINDOW_SECONDS))
    .groupBy(schema.funnelEvents.step)
    .all();
  const byStep = new Map(rows.map((r) => [r.step, r.n]));
  const counts = ORDER.map((step) => ({ step, n: byStep.get(step) ?? 0 }));

  const stuck = await d
    .select({ request: schema.serverRequests, user: schema.users })
    .from(schema.serverRequests)
    .innerJoin(schema.users, eq(schema.serverRequests.userId, schema.users.discordId))
    .where(
      and(
        eq(schema.serverRequests.state, "approved"),
        isNull(schema.serverRequests.joinedAt),
        lt(schema.serverRequests.decidedAt, now - STUCK_AFTER_SECONDS),
        // Recent enough to act on: let in within the window, or still holding a live invite.
        sql`(${schema.serverRequests.decidedAt} >= ${now - WINDOW_SECONDS} OR ${schema.serverRequests.inviteExpiresAt} > ${now})`,
      ),
    )
    .orderBy(desc(schema.serverRequests.decidedAt))
    .limit(50)
    .all();

  const failed = await d
    .select({ event: schema.funnelEvents, user: schema.users })
    .from(schema.funnelEvents)
    .leftJoin(schema.users, eq(schema.funnelEvents.userId, schema.users.discordId))
    .where(
      and(
        gte(schema.funnelEvents.at, now - WINDOW_SECONDS),
        sql`${schema.funnelEvents.step} IN ('role.failed', 'door.invite-revoke-failed', 'signin.failed', 'door.asked')`,
      ),
    )
    .orderBy(desc(schema.funnelEvents.at))
    .limit(50)
    .all();

  const claims = await d
    .select()
    .from(schema.interestClaims)
    .where(isNull(schema.interestClaims.confirmedBy))
    .orderBy(desc(schema.interestClaims.createdAt))
    .limit(50)
    .all();

  return {
    counts,
    notJoined: stuck.map(({ request, user }) => ({
      person: personFrom(user),
      letInAt: request.decidedAt,
      inviteExpiresAt: request.inviteExpiresAt,
    })),
    failures: failed.map(({ event, user }) => ({
      at: event.at,
      step: event.step,
      person: user ? personFrom(user) : null,
      target: event.target,
      detail: event.detail,
    })),
    unconfirmed: claims.map((c) => ({
      username: c.username,
      target: c.targetType === "campaign_forming" ? campaignTarget(c.targetId) : dayTarget(c.targetId),
      at: c.createdAt,
    })),
  };
}
