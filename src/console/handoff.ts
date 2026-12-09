import { and, eq, gt, gte, lt, or, sql } from "drizzle-orm";
import type { Env } from "../env.ts";
import { db, schema } from "../db/index.ts";
import { GET_JARVIS, escapeHtml, shell } from "./login-link-page.ts";

/**
 * Finishing a sign-in in the browser it started in, when Discord sent the
 * person back somewhere else (see `login_handoffs`).
 *
 * The browser Discord returned to is shown a code and is *not* signed in:
 * a callback that lands without this browser's own state cookie could be
 * somebody else's, handed over to sign the visitor in as them. The browser
 * that started holds the state cookie; it types the code, and only that pair
 * signs it in. Kith never asks for the code anywhere else, and the page says so.
 */
const HANDOFF_SECONDS = 10 * 60;
const MAX_TRIES = 5;

function sixDigits(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000;
  return n.toString().padStart(6, "0");
}

/**
 * The code for this sign-in, or undefined if somebody else already has one
 * for it. The same person signing in again on it (a lost code page, five
 * wrong tries) gets a fresh code; a different account never takes over a
 * sign-in somebody is still waiting on, only one whose tries are spent.
 */
export async function startHandoff(
  env: Env,
  nonce: string,
  userId: string,
  stateExpiresAt: number,
): Promise<string | undefined> {
  const now = Math.floor(Date.now() / 1000);
  const code = sixDigits();
  // Never outlives the sign-in it belongs to: the browser typing it needs its state.
  const expiresAt = Math.min(now + HANDOFF_SECONDS, stateExpiresAt);
  const d = db(env);
  await d.delete(schema.loginHandoffs).where(lt(schema.loginHandoffs.expiresAt, now));
  const made = await d
    .insert(schema.loginHandoffs)
    .values({ nonce, userId, code, expiresAt })
    .onConflictDoUpdate({
      target: schema.loginHandoffs.nonce,
      set: { userId, code, tries: 0, expiresAt },
      // The same person again, or a code nobody can use any more.
      setWhere: or(eq(schema.loginHandoffs.userId, userId), gte(schema.loginHandoffs.tries, MAX_TRIES))!,
    })
    .returning({ nonce: schema.loginHandoffs.nonce });
  return made.length ? code : undefined;
}

export type Redeemed = { userId: string } | { refused: "wrong" | "gone" };

function sameCode(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The person behind this browser's state, if `code` is theirs. Five tries,
 * then gone. Each try is spent before the code is compared, in one statement,
 * so tries sent side by side can't get more than five guesses between them.
 */
export async function redeemHandoff(env: Env, nonce: string, code: string): Promise<Redeemed> {
  const now = Math.floor(Date.now() / 1000);
  const d = db(env);
  // A slip of the finger (a digit short) isn't a guess, so it costs no try.
  if (!/^\d{6}$/.test(code)) {
    const row = await d.select().from(schema.loginHandoffs).where(eq(schema.loginHandoffs.nonce, nonce)).get();
    return row && row.expiresAt > now && row.tries < MAX_TRIES ? { refused: "wrong" } : { refused: "gone" };
  }
  const spent = await d
    .update(schema.loginHandoffs)
    .set({ tries: sql`${schema.loginHandoffs.tries} + 1` })
    .where(
      and(
        eq(schema.loginHandoffs.nonce, nonce),
        lt(schema.loginHandoffs.tries, MAX_TRIES),
        gt(schema.loginHandoffs.expiresAt, now),
      ),
    )
    .returning({ code: schema.loginHandoffs.code, userId: schema.loginHandoffs.userId });
  const row = spent[0];
  if (!row) return { refused: "gone" };
  if (!sameCode(code, row.code)) return { refused: "wrong" };
  // Single use: whoever deletes it is the one sign-in it makes.
  const taken = await d
    .delete(schema.loginHandoffs)
    .where(eq(schema.loginHandoffs.nonce, nonce))
    .returning({ nonce: schema.loginHandoffs.nonce });
  return taken.length ? { userId: row.userId } : { refused: "gone" };
}

/** Shown where Discord sent them back, when that isn't where they started. */
export function handoffCodePage(code: string, name: string): string {
  const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
  return shell(`<h1>Almost there</h1>
<p>You signed in with Discord as <strong>${escapeHtml(name)}</strong>. Go back to Kith where you started (the Kith app, or the tab you were in), and type this code:</p>
<p class="code">${spaced}</p>
<p class="muted">It works for the next few minutes. This code signs in as you: only type it on a Kith page you opened yourself, and never give it to anybody, even somebody who says they're from Kith. If you didn't just start signing in to Kith, close this page.</p>
<p class="muted">Rather stay here? <a href="/console/login">Sign in in this browser instead</a>.</p>
${GET_JARVIS}`);
}

/**
 * The page that opens the Discord app. On a phone it tries the app straight
 * away (where people are already signed in), and if the app doesn't take over
 * it offers the app again or the website. On a computer it goes to Discord's
 * website, whose login page can also be done by scanning a QR code with the
 * phone app. Coming back to it after signing in elsewhere, it asks for the
 * code, or moves on by itself when this browser is signed in already.
 */
export function appLaunchPage(
  urls: { ios: string; android: string; web: string },
  next: string,
  launch = true,
): string {
  const data = JSON.stringify({ ...urls, next, launch }).replace(/</g, "\\u003c");
  return shell(`<h1>Signing in with Discord</h1>
<p id="opening">Opening the Discord app…</p>
<div id="choices" hidden>
  <p>Didn't open?</p>
  <p><a class="button" id="again" href="#">Open the Discord app</a></p>
  <p><a id="web" href="#">Use Discord in the browser instead</a></p>
</div>
<form id="code" method="post" action="/console/login/handoff" hidden>
  <p>Signed in with Discord on another screen? Type the code it showed you.</p>
  <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" placeholder="123 456" required>
  <button type="submit">Sign in</button>
</form>
${GET_JARVIS}
<script>
(function () {
  var d = ${data};
  var ua = navigator.userAgent;
  var ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var android = /Android/.test(ua);
  var web = document.getElementById("web");
  web.href = d.web;
  if (!ios && !android) { location.replace(d.web); return; }
  var appFirst = android ? d.android : d.ios;
  document.getElementById("again").href = appFirst;
  function show() { document.getElementById("opening").hidden = true; document.getElementById("choices").hidden = false; document.getElementById("code").hidden = false; }
  var left = false;
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) { left = true; return; }
    if (!left) return;
    fetch("/console/login/handoff/status", { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (s) {
        if (s.signedIn) location.replace(d.next);
        else show();
      })
      .catch(function () {});
  });
  // Coming back to this page (a reload, the back button) offers the choices
  // instead of throwing them at the app again.
  if (!d.launch) { show(); return; }
  var here = new URL(location.href);
  here.searchParams.set("resume", "1");
  history.replaceState(null, "", here.toString());
  location.href = appFirst;
  setTimeout(function () {
    if (!document.hidden && !left) { document.getElementById("opening").hidden = true; document.getElementById("choices").hidden = false; }
  }, 1500);
})();
</script>`);
}
