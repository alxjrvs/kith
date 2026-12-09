/**
 * The page a `/console` sign-in link opens. It names the account and signs in
 * only when that person presses the button (a POST). Opening the link alone
 * does nothing: a link preview, a prefetch, or a link passed to somebody else
 * cannot quietly sign a browser in as anyone.
 *
 * `same-origin` referrers, never `no-referrer`: under that policy a browser sends
 * `Origin: null` with the form, and the POST checks the origin.
 *
 * Plain HTML from the Worker rather than an SPA route: it has one job, and it
 * must work before the site's own script knows who anybody is.
 */
/** "Something broken?" on every error page the Worker draws (Jrvs, 2026-12-09). */
export const GET_JARVIS =
  '<p class="muted">Something broken? Text <a href="sms:+17814757398">781-475-7398</a> to get Jarvis.</p>';

/** A plain page for something that went wrong on the way in, with who to text. */
export function errorPage(title: string, words: string): string {
  return shell(`<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(words)} <a href="/">Back to the front page</a></p>
${GET_JARVIS}`);
}

export function loginLinkPage(
  link: { token: string; name: string; next?: string | undefined } | undefined,
): string {
  const body = link
    ? `<h1>Sign in to Kith</h1>
<p>You're signing in as <strong>${escapeHtml(link.name)}</strong>, from your Discord.</p>
<form method="post" action="/console/login/discord">
  <input type="hidden" name="t" value="${escapeHtml(link.token)}">
  ${link.next ? `<input type="hidden" name="next" value="${escapeHtml(link.next)}">` : ""}
  <button type="submit">Sign in</button>
</form>
<p class="muted">Not you? Close this page.</p>`
    : `<h1>That sign-in link has run out</h1>
<p>Type <strong>/console</strong> in the Kith Discord server for a fresh one, or <a href="/">sign in from the front page</a>.</p>
${GET_JARVIS}`;
  return shell(body);
}

export function shell(body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="same-origin">
<title>Sign in to Kith</title>
<style>
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #211d1b; color: #f4eee8;
    font: 17px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 26rem; padding: 2rem 1.5rem; text-align: center; }
  h1 { font-size: 1.6rem; margin: 0 0 .75rem; }
  .muted { color: #c4b8ad; font-size: .9rem; }
  a { color: #ffb38a; }
  button, a.button { display: inline-block; margin: 1rem 0; font: inherit; font-weight: 600; padding: .8rem 2.2rem; border: 0;
    border-radius: 8px; background: #ff8a4c; color: #1c1714; cursor: pointer; text-decoration: none; }
  input { font: inherit; font-size: 1.4rem; letter-spacing: .2em; text-align: center; width: 9ch; padding: .6rem; border-radius: 8px;
    border: 1px solid #8f8177; background: #181513; color: #f4eee8; }
  .code { font-size: 2.4rem; font-weight: 700; letter-spacing: .15em; margin: .5rem 0; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
