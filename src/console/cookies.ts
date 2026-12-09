import type { Env } from "../env.ts";

/**
 * The console session, carried in a signed cookie rather than a table.
 *
 * There is nothing in it but a Discord id and an expiry, because there is
 * nothing else it may be trusted for: roles are read with the bot token on every
 * request that needs them, so a stale cookie cannot carry a stale permission.
 *
 * `HttpOnly` so script cannot read it, `Secure` so it never crosses plaintext,
 * `SameSite=Lax` so a form on another origin cannot act as the user while still
 * letting the OAuth redirect arrive with it, and `Path=/` because the API and
 * the SPA are the same origin by design.
 */
export const SESSION_COOKIE = "kith_session";
export const STATE_COOKIE = "kith_oauth_state";
/** Where to land after the callback: the page "Sign in" was pressed on. */
export const NEXT_COOKIE = "kith_next";

/**
 * Sixty days, renewed as it is used (see `renewing`). Signing in is the part of
 * Kith people find hardest, so somebody who keeps coming back should almost
 * never have to do it twice. The cookie still carries nothing a role is read
 * from: roles come from the bot token on every request.
 */
export const SESSION_SECONDS = 60 * 24 * 60 * 60;
/** A session this old (a week) is re-issued for another full term on its next use. */
const RENEW_AFTER_SECONDS = 7 * 24 * 60 * 60;
/** How long a sign-in link from Discord (`/console`) stays good. */
export const LOGIN_LINK_SECONDS = 10 * 60;
/** Long enough to log in (in the Discord app and back, too), short enough that a leaked link is not a key. */
const STATE_SECONDS = 20 * 60;

/**
 * Everything signed with this key names what it is for, and the purpose is
 * *inside* the signed bytes.
 *
 * Without that, two things signed over the same shape of payload with the same
 * key are interchangeable — a short-lived token meant only to start a login
 * would be a valid session cookie, and it travels in a URL, where a browser
 * puts it in history and a link preview fetches it. The prefix is what makes
 * "this is a session" a thing the signature attests to rather than a thing the
 * reader assumes.
 */
export type Purpose = "session" | "login" | "state";

/**
 * How a session was begun. `oauth` is Discord's authorize page, and lives only
 * while Kith's stored token pair for that person still refreshes. `discord` is a
 * link the bot handed that person inside Discord (`/console`): Discord already
 * told Kith who clicked, so there is no token pair to check.
 *
 * An `oauth` cookie is written exactly as before this existed, so every cookie
 * already in a browser still reads.
 */
export type SessionVia = "oauth" | "discord";

export interface SessionClaim {
  userId: string;
  via: SessionVia;
  /** Unix seconds. */
  expiresAt: number;
  /** Unix seconds: when this cookie was written (sessions are all one length). */
  issuedAt: number;
}

export async function issueSession(
  env: Env,
  userId: string,
  now: Date,
  via: SessionVia = "oauth",
): Promise<string> {
  const expiresAt = Math.floor(now.getTime() / 1000) + SESSION_SECONDS;
  const payload = via === "oauth" ? `${userId}.${expiresAt}` : `${userId}.${expiresAt}.${via}`;
  return `${payload}.${await sign(env, "session", payload)}`;
}

/**
 * A fresh cookie for a session worth renewing, or undefined. Somebody who uses
 * Kith at least every couple of months stays signed in indefinitely.
 */
export async function renewing(
  env: Env,
  claim: SessionClaim,
  now: Date,
): Promise<string | undefined> {
  if (Math.floor(now.getTime() / 1000) - claim.issuedAt < RENEW_AFTER_SECONDS) return undefined;
  return issueSession(env, claim.userId, now, claim.via);
}

/**
 * A sign-in link's token: for ten minutes it can sign a browser in as `userId`,
 * as many times as it is used (Discord on a phone often opens it in its own
 * browser first, and a second tap should still work). Only ever minted in reply
 * to that person's own interaction and shown only to them (an ephemeral reply),
 * and opening it only shows a page naming the account; signing in takes a press
 * there (a POST), so a link preview or a link passed to somebody else does not
 * quietly sign anybody in.
 */
export async function issueLoginToken(env: Env, userId: string, now: Date): Promise<string> {
  const expiresAt = Math.floor(now.getTime() / 1000) + LOGIN_LINK_SECONDS;
  const payload = `${userId}.${expiresAt}`;
  return `${payload}.${await sign(env, "login", payload)}`;
}

/** The id a sign-in link names, if it is ours and still good. */
export async function readLoginToken(
  env: Env,
  token: string | undefined,
  now: Date,
): Promise<string | undefined> {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [userId, expiresAt, signature] = parts as [string, string, string];
  if (!/^\d+$/.test(userId) || !/^\d+$/.test(expiresAt)) return undefined;
  if (!(await verify(env, "login", `${userId}.${expiresAt}`, signature))) return undefined;
  if (Number(expiresAt) <= Math.floor(now.getTime() / 1000)) return undefined;
  return userId;
}

/**
 * The id in a cookie that is both unexpired and genuinely ours, or undefined.
 *
 * Undefined is the only failure mode on purpose: a tampered cookie, an expired
 * one and a missing one are all "not logged in", and distinguishing them in the
 * response tells an attacker which half of the guess was right.
 */
export async function readSession(
  env: Env,
  cookie: string | undefined,
  now: Date,
): Promise<string | undefined> {
  return (await readSessionClaim(env, cookie, now))?.userId;
}

/** The whole of what a session cookie says, if it is ours and unexpired. */
export async function readSessionClaim(
  env: Env,
  cookie: string | undefined,
  now: Date,
): Promise<SessionClaim | undefined> {
  if (!cookie) return undefined;

  const cut = cookie.lastIndexOf(".");
  if (cut < 0) return undefined;

  const payload = cookie.slice(0, cut);
  const signature = cookie.slice(cut + 1);
  if (!(await verify(env, "session", payload, signature))) return undefined;

  const [userId, expiresAt, via = "oauth", ...rest] = payload.split(".");
  if (!userId || !expiresAt || rest.length > 0) return undefined;
  if (via !== "oauth" && via !== "discord") return undefined;
  if (Number(expiresAt) <= Math.floor(now.getTime() / 1000)) return undefined;

  return { userId, via, expiresAt: Number(expiresAt), issuedAt: Number(expiresAt) - SESSION_SECONDS };
}

export function sessionCookie(value: string): string {
  return attributes(`${SESSION_COOKIE}=${value}`, SESSION_SECONDS);
}

export function stateCookie(value: string): string {
  return attributes(`${STATE_COOKIE}=${value}`, STATE_SECONDS);
}

export function nextCookie(path: string): string {
  return attributes(`${NEXT_COOKIE}=${encodeURIComponent(path)}`, STATE_SECONDS);
}

/**
 * A same-origin path, or undefined.
 *
 * The value arrives already decoded (Hono decodes the query string) and is
 * never decoded again here. Only a path is ever honoured: `//evil.example` and `/\\evil.example` are
 * read by browsers as another host, so anything that is not a single leading
 * slash followed by something other than a slash or backslash is refused, and
 * the landing falls back to the default.
 */
export function safeNext(path: string | undefined | null): string | undefined {
  if (!path) return undefined;
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) return undefined;
  // Control characters, and anything a Location header cannot carry as-is.
  if (/[\u0000-\u001f\u007f]/.test(path) || /[^\u0020-\u007e]/.test(path)) return undefined;
  return path;
}

/** The cookie holds the path URI-encoded; a value that will not decode is no path. */
export function nextFromCookie(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return safeNext(decodeURIComponent(raw));
  } catch {
    return undefined;
  }
}

/** Same attributes, zero age: the only way a Set-Cookie removes one. */
export function clear(name: string): string {
  return attributes(`${name}=`, 0);
}

function attributes(pair: string, maxAge: number): string {
  return `${pair}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=") || undefined;
  }
  return undefined;
}

/**
 * The OAuth `state`: 128 random bits, an expiry, and Kith's signature over
 * both. The cookie copy is what a normal callback checks. The signature is
 * what lets a callback that lands in a *different* browser (Discord's app
 * often sends people back to their default browser, not the installed game
 * app they started in) know the state is Kith's and still fresh, so it can
 * offer a code to carry back, without signing that browser in.
 */
export async function mintSignedState(env: Env, now: Date): Promise<string> {
  const payload = `${mintState()}.${Math.floor(now.getTime() / 1000) + STATE_SECONDS}`;
  return `${payload}.${await sign(env, "state", payload)}`;
}

/** The nonce of a state Kith signed and that hasn't run out, or undefined. */
export async function readSignedState(env: Env, state: string | undefined, now: Date): Promise<string | undefined> {
  if (!state) return undefined;
  const parts = state.split(".");
  if (parts.length !== 3) return undefined;
  const [nonce, expiresAt, signature] = parts as [string, string, string];
  if (!/^[0-9a-f]{32}$/.test(nonce) || !/^\d+$/.test(expiresAt)) return undefined;
  if (!(await verify(env, "state", `${nonce}.${expiresAt}`, signature))) return undefined;
  if (Number(expiresAt) <= Math.floor(now.getTime() / 1000)) return undefined;
  return nonce;
}

/** 128 bits. Used for the OAuth `state`, which exists only to be unguessable. */
export function mintState(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function key(env: Env): Promise<CryptoKey> {
  if (!env.CONSOLE_SESSION_SECRET) throw new Error("CONSOLE_SESSION_SECRET is not set");
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.CONSOLE_SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function sign(env: Env, purpose: Purpose, payload: string): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await key(env),
    new TextEncoder().encode(`${purpose}:${payload}`),
  );
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * `crypto.subtle.verify` rather than comparing strings: a `===` on a MAC leaks
 * how many leading bytes were right, one request at a time.
 */
export async function verify(
  env: Env,
  purpose: Purpose,
  payload: string,
  signature: string,
): Promise<boolean> {
  const bytes = signature.match(/../g);
  if (!bytes || bytes.length !== 32) return false;

  return crypto.subtle.verify(
    "HMAC",
    await key(env),
    Uint8Array.from(bytes, (byte) => Number.parseInt(byte, 16)),
    new TextEncoder().encode(`${purpose}:${payload}`),
  );
}
