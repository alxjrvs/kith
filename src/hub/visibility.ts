import { and, eq } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import type { Visibility } from "../db/schema.ts";
import { SETTING_KEYS, getSetting } from "../db/settings.ts";
import { holdsOrganiserRole } from "../console/roles.ts";

/**
 * Who is looking. `userId` is absent for somebody who has not signed in;
 * `organiser` is `canAct` on the site's circle, never anything the viewer holds.
 */
export interface Viewer {
  userId: string | undefined;
  organiser: boolean;
}

export const ANONYMOUS: Viewer = { userId: undefined, organiser: false };

/**
 * The one rule for the whole site, like `quorum.ts` is for attendance:
 * public is anybody, members is the people on the thing (and organisers),
 * organisers is organisers. Nothing else decides it a second way.
 */
export function canSee(visibility: Visibility, viewer: Viewer, isMember: boolean): boolean {
  if (viewer.organiser) return true;
  switch (visibility) {
    case "public":
      return true;
    case "members":
      return viewer.userId !== undefined && isMember;
    default:
      return false;
  }
}

export function isVisibility(value: unknown): value is Visibility {
  return value === "public" || value === "members" || value === "organisers";
}

/** Where somebody is acting: a circle, and the campaign in it when there is one. */
export interface ActScope {
  circleId: string;
  /** A campaign's GMs may act on that campaign, and only that one. */
  campaignId?: string;
  /**
   * The roles Discord signed into an interaction's payload. Given, they are
   * read instead of asking Discord, so a button costs no REST call; an
   * interaction with no member (a DM) passes none and holds no role.
   */
  memberRoles?: readonly string[];
}

/**
 * The one rule for who may act, beside `canSee` for who may look: the circle's
 * owner, an organiser Kith keeps for it, anybody holding its server's
 * organiser role, and, for one campaign, that campaign's GMs. Nothing else
 * decides it a second way.
 *
 * Fails closed: a circle that names no role grants it to nobody, and a
 * Discord failure while asking for the role is thrown, not read as "no".
 */
export async function canAct(env: Env, userId: string | undefined, scope: ActScope): Promise<boolean> {
  if (!userId) return false;
  const d = db(env);

  const circle = await d
    .select({ ownerUserId: schema.circles.ownerUserId })
    .from(schema.circles)
    .where(eq(schema.circles.id, scope.circleId))
    .get();
  if (circle?.ownerUserId === userId) return true;

  const organiser = await d
    .select({ userId: schema.circleOrganisers.userId })
    .from(schema.circleOrganisers)
    .where(and(eq(schema.circleOrganisers.circleId, scope.circleId), eq(schema.circleOrganisers.userId, userId)))
    .get();
  if (organiser) return true;

  if (scope.campaignId) {
    const member = await d
      .select({ role: schema.campaignMembers.role })
      .from(schema.campaignMembers)
      .where(and(eq(schema.campaignMembers.campaignId, scope.campaignId), eq(schema.campaignMembers.userId, userId)))
      .get();
    if (member?.role === "gm") return true;
  }

  if (scope.memberRoles) {
    const roleId = await getSetting<string>(env, SETTING_KEYS.organiserRoleId, scope.circleId);
    return roleId ? scope.memberRoles.includes(roleId) : false;
  }
  return (await holdsOrganiserRole(env, scope.circleId, userId)) ?? false;
}

/**
 * Whether anybody at all can run a circle: an owner, an organiser, or a role
 * to read in a server it has. A circle with none of them is a missing setting
 * rather than a refused person, so the console answers 503 for it and names
 * the key.
 */
export async function isAdministered(env: Env, circleId: string): Promise<boolean> {
  const d = db(env);
  const circle = await d
    .select({ ownerUserId: schema.circles.ownerUserId })
    .from(schema.circles)
    .where(eq(schema.circles.id, circleId))
    .get();
  if (circle?.ownerUserId) return true;
  const organiser = await d
    .select({ userId: schema.circleOrganisers.userId })
    .from(schema.circleOrganisers)
    .where(eq(schema.circleOrganisers.circleId, circleId))
    .get();
  if (organiser) return true;
  return (
    Boolean(await getSetting<string>(env, SETTING_KEYS.organiserRoleId, circleId)) &&
    Boolean(await getSetting<string>(env, SETTING_KEYS.guildId, circleId))
  );
}
