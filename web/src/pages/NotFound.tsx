import { Link } from "@tanstack/react-router";
import { GetJarvis } from "../components/GetJarvis.tsx";

export function NotFound() {
  return (
    <main className="page">
      <h1>Nothing here</h1>
      <p className="muted">
        Kith does not have a page at this address. <Link to="/">Back to the front page</Link>
      </p>
      <GetJarvis />
    </main>
  );
}

/** Anything a page throws while drawing itself, rather than a blank screen. */
export function Broken() {
  return (
    <main className="page">
      <h1>Something went wrong</h1>
      <p className="muted">
        This page didn't load. Try again in a moment, or <Link to="/">go back to the front page</Link>.
      </p>
      <GetJarvis />
    </main>
  );
}
