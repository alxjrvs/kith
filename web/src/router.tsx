import { sendView } from "./views.ts";
import { Navigate, Outlet, createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { Header } from "./components/Header.tsx";
import { SiteFooter } from "./components/SiteFooter.tsx";
import { Home } from "./pages/Home.tsx";
import { Games } from "./pages/Games.tsx";
import { GameHome, PublicDay } from "./pages/GameHome.tsx";
import { Join } from "./pages/Join.tsx";
import { Agenda } from "./pages/Agenda.tsx";
import { Profile } from "./pages/Profile.tsx";
import { Landing } from "./pages/Landing.tsx";
import { useMe } from "./api.ts";
import { Table } from "./pages/Table.tsx";
import { GameKnowledgePage, TableKnowledgePage } from "./pages/KnowledgePage.tsx";
import { Broken, NotFound } from "./pages/NotFound.tsx";
import { Rules } from "./pages/Rules.tsx";

/**
 * Every page here wears the site header, and every one of them is for people
 * who have signed in. Signed out, the only pages are the front page (the
 * slideshow) and each game's own page, as somebody not on it sees it. A game
 * day's own page is one of those. Anything else goes to the nearest of them
 * rather than showing the app around it.
 */
function Shell() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data?.signedIn) return <PublicOnly />;
  return (
    <>
      <Header />
      <Outlet />
    </>
  );
}

function PublicOnly() {
  // Read once: while the redirect below is under way the router's location is
  // already the target, and reading it again would send a game day on to "/".
  const [path] = useState(() => window.location.pathname);
  const day = path.match(/^\/table\/game-day\/([^/]+)/);
  if (day) return <PublicDay id={decodeURIComponent(day[1]!)} />;
  const game = path.match(/^\/(?:games|table\/campaign)\/([^/]+)/);
  if (game) return <Navigate to="/games/$slug" params={{ slug: decodeURIComponent(game[1]!) }} replace />;
  return <Navigate to="/" replace />;
}

/** Every page, then the site footer under it once Kith knows who is looking. */
function Root() {
  const me = useMe();
  return (
    <>
      <Outlet />
      {me.isPending ? null : <SiteFooter signedIn={me.data?.signedIn === true} />}
    </>
  );
}

const rootRoute = createRootRoute({ component: Root, notFoundComponent: NotFound, errorComponent: Broken });
const shell = createRoute({ getParentRoute: () => rootRoute, id: "shell", component: Shell });

/**
 * The front page. Signed out, it is the landing: every game, one screen, and a
 * way in. Signed in, it is the usual home with the site header.
 */
function Front() {
  const me = useMe();
  if (me.isPending) return <div className="show" aria-busy="true" />;
  if (!me.data?.signedIn) return <Landing />;
  return (
    <>
      <Header />
      <Home />
    </>
  );
}

const home = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Front });
/** There is no searching for a game any more: the games are the hub. Old links land there. */
const find = createRoute({
  getParentRoute: () => shell,
  path: "/find",
  beforeLoad: () => {
    throw redirect({ to: "/games", replace: true });
  },
});
const games = createRoute({ getParentRoute: () => shell, path: "/games", component: Games });
/** A home base is full screen at the top, so it brings its own header. */
const gameHome = createRoute({ getParentRoute: () => rootRoute, path: "/games/$slug", component: GameHome });

/** A new page arrives with the title typed on the home base. */
const titleSearch = (search: Record<string, unknown>): { title?: string } =>
  typeof search.title === "string" ? { title: search.title } : {};

const gamePage = createRoute({
  getParentRoute: () => shell,
  path: "/games/$slug/$page",
  component: GameKnowledgePage,
  validateSearch: titleSearch,
});
const agenda = createRoute({ getParentRoute: () => shell, path: "/agenda", component: Agenda });
const coc = createRoute({ getParentRoute: () => shell, path: "/coc", component: Rules });
/** The rules' first address, kept for links already shared. */
const rules = createRoute({
  getParentRoute: () => shell,
  path: "/rules",
  beforeLoad: () => {
    throw redirect({ to: "/coc", replace: true });
  },
});
const profile = createRoute({ getParentRoute: () => shell, path: "/profile", component: Profile });
const table = createRoute({ getParentRoute: () => shell, path: "/table/$kind/$id", component: Table });
const knowledge = createRoute({
  getParentRoute: () => shell,
  path: "/table/$kind/$id/$slug",
  component: TableKnowledgePage,
  validateSearch: titleSearch,
});

/** The slideshow, for anyone: signed out it is also the front page; signed in, the header links here. */
const slideshow = createRoute({ getParentRoute: () => rootRoute, path: "/slideshow", component: Landing });

/**
 * A join link used to open a separate splash page. There is no splash now: a
 * game's join link is just its page, so links already shared in Discord land
 * there.
 */
const join = createRoute({ getParentRoute: () => rootRoute, path: "/join/$kind/$id", component: Join });

const routeTree = rootRoute.addChildren([shell.addChildren([find, games, gamePage, agenda, coc, rules, profile, table, knowledge]), home, slideshow, gameHome, join]);

export const router = createRouter({ routeTree, defaultPreload: "intent" });

router.subscribe("onResolved", ({ toLocation }) => sendView(toLocation.pathname));

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
