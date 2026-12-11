import { env } from "cloudflare:test";

/**
 * Every setting gone, Kith's own and the first circle's, and the first circle
 * back to no server, no owner and no organisers: what `DELETE FROM settings`
 * meant before settings moved onto circles (phase 9).
 */
export async function resetSettings(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings"),
    env.DB.prepare("DELETE FROM circle_settings"),
    env.DB.prepare("DELETE FROM circle_organisers"),
    env.DB.prepare("UPDATE circles SET guild_id = NULL, owner_user_id = NULL WHERE id = 'kith'"),
  ]);
}
