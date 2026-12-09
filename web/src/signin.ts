/**
 * Where "Sign in with Discord" goes. `next` brings the person back to the page
 * they pressed it on; the Worker only honours a same-origin path. It is always
 * sent, because a login with no `next` is the slash command's and lands in the
 * organiser console.
 */
export function signInHref(next: string = currentPath()): string {
  // `app=1`: open the Discord app on a phone, where people are already signed in.
  return `/console/login?app=1&next=${encodeURIComponent(next)}`;
}

function currentPath(): string {
  return typeof window === "undefined" ? "/" : window.location.pathname + window.location.search;
}

/**
 * One click from a signup button to signed up: signed out, the button signs
 * you in with what you pressed riding along in `next`, and the page finishes
 * the signup when you come back. `for` names the listing so a page with
 * several cards finishes only the one pressed.
 */
export type SignupAction = "in" | "interested";

export function signUpThroughSignIn(
  listing: { kind: string; id: string },
  action: SignupAction,
  path: string = currentPath(),
): string {
  const url = new URL(path, "https://kith.invalid");
  url.searchParams.set("signup", action);
  url.searchParams.set("for", `${listing.kind}:${listing.id}`);
  url.searchParams.delete("signin");
  return signInHref(url.pathname + url.search);
}

/** The signup a sign-in brought back for this listing, if any. */
export function pendingSignup(listing: { kind: string; id: string }): SignupAction | undefined {
  if (typeof window === "undefined") return undefined;
  const params = new URLSearchParams(window.location.search);
  if (params.get("for") !== `${listing.kind}:${listing.id}`) return undefined;
  const action = params.get("signup");
  return action === "in" || action === "interested" ? action : undefined;
}

/** Sign-in came back without finishing (Cancel on Discord's page). */
export function signInCancelled(): boolean {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("signin") === "cancelled";
}

/** Take the sign-in leftovers off the address bar, so a reload doesn't repeat them. */
export function clearSignupParams(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  for (const key of ["signup", "for", "signin"]) url.searchParams.delete(key);
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}

/**
 * Pressing a signup button signed out leaves a note in this tab. Coming back
 * to the page still signed out (the Back button, say) with the note there is
 * how the page knows somebody fell off sign-in, and offers the fallback.
 */
const LEFT_FOR_SIGN_IN = "kith_left_for_sign_in";

export function noteLeftForSignIn(listing: { kind: string; id: string }): void {
  try {
    sessionStorage.setItem(LEFT_FOR_SIGN_IN, `${listing.kind}:${listing.id}`);
  } catch {
    // Private mode: the cancel redirect still offers the fallback.
  }
}

export function leftForSignIn(listing: { kind: string; id: string }): boolean {
  try {
    return sessionStorage.getItem(LEFT_FOR_SIGN_IN) === `${listing.kind}:${listing.id}`;
  } catch {
    return false;
  }
}

export function forgetLeftForSignIn(): void {
  try {
    sessionStorage.removeItem(LEFT_FOR_SIGN_IN);
  } catch {
    // nothing to forget
  }
}
