import { and, desc, gte, lt, sql } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";

/**
 * Page views: one counter per public page, per day, signed in or not
 * (`page_views`). The site sends one when a page opens; the hub route checks
 * the page is one the viewer may see before it is counted here.
 *
 * Nothing about the visitor is kept, so this can't tell two visits by one
 * person from two people. It answers "is anybody looking", not "who".
 */
export async function countView(env: Env, target: string, signedIn: boolean, now = new Date()): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  try {
    await db(env)
      .insert(schema.pageViews)
      .values({ day, target, signedIn: signedIn ? 1 : 0, n: 1 })
      .onConflictDoUpdate({
        target: [schema.pageViews.day, schema.pageViews.target, schema.pageViews.signedIn],
        set: { n: sql`${schema.pageViews.n} + 1` },
      });
  } catch (error) {
    console.warn("views: could not count", target, error);
  }
}

/** Keep 90 days, like the way-in log. */
export async function pruneViews(env: Env, now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - 90 * 86_400_000).toISOString().slice(0, 10);
  await db(env).delete(schema.pageViews).where(lt(schema.pageViews.day, cutoff));
}

export interface PageRow {
  target: string;
  signedOut: number;
  signedIn: number;
  /** Signups (In or Interested) on the same thing over the same 30 days. */
  signups: number;
}

/** The last 30 days by page, busiest first. */
export async function viewsByPage(env: Env, now = new Date()): Promise<PageRow[]> {
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const sinceAt = Math.floor(now.getTime() / 1000) - 30 * 86_400;
  const d = db(env);
  const views = await d
    .select({
      target: schema.pageViews.target,
      signedOut: sql<number>`sum(case when ${schema.pageViews.signedIn} = 0 then ${schema.pageViews.n} else 0 end)`,
      signedIn: sql<number>`sum(case when ${schema.pageViews.signedIn} = 1 then ${schema.pageViews.n} else 0 end)`,
    })
    .from(schema.pageViews)
    .where(gte(schema.pageViews.day, since))
    .groupBy(schema.pageViews.target)
    .orderBy(desc(sql`sum(${schema.pageViews.n})`))
    .limit(50)
    .all();
  const signups = await d
    .select({ target: schema.funnelEvents.target, n: sql<number>`count(*)` })
    .from(schema.funnelEvents)
    .where(and(gte(schema.funnelEvents.at, sinceAt), sql`${schema.funnelEvents.step} = 'signup.made'`))
    .groupBy(schema.funnelEvents.target)
    .all();
  const byTarget = new Map(signups.map((s) => [s.target, s.n]));
  return views.map((v) => ({ ...v, signups: byTarget.get(v.target) ?? 0 }));
}
