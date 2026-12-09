/**
 * Tells Kith a public page was opened, for the console's visit counts
 * (src/obs/views.ts). Sends only which page; Kith keeps a count per day and
 * nothing about who. Never in the way: failures are ignored.
 */
type View = { page: "front" } | { page: "game"; id: string } | { page: "game-day"; id: string };

/**
 * The pages a newcomer lands on. Not `/join/...`: a join link only forwards
 * to one of these, which is counted when it opens.
 */
export function viewFor(pathname: string): View | undefined {
  try {
    if (pathname === "/") return { page: "front" };
    const game = /^\/games\/([^/]+)\/?$/.exec(pathname);
    if (game) return { page: "game", id: decodeURIComponent(game[1]!) };
    const day = /^\/table\/game-day\/([^/]+)\/?$/.exec(pathname);
    if (day) return { page: "game-day", id: decodeURIComponent(day[1]!) };
  } catch {
    // A mangled address isn't a page anybody can see.
  }
  return undefined;
}

let last: string | undefined;

export function sendView(pathname: string): void {
  const view = viewFor(pathname);
  // The same page again (a search param changing, a re-render) isn't a new
  // visit; coming back to it from somewhere else is.
  if (pathname === last) return;
  last = pathname;
  if (!view) return;
  void fetch("/api/hub/view", {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(view),
  }).catch(() => {});
}
