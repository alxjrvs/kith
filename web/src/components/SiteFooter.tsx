import { Link } from "@tanstack/react-router";
import { Footer } from "@srdtown/ui/react/footer";

/**
 * The foot of every scrolling page: Kith's own links on the left and the
 * JRVS.works stamp on the right, on one slim line. The one-screen slideshow
 * and a game's signed-out page show the stamp in their own bottom bar instead
 * (Landing.tsx), so the footer stays hidden under them.
 */
export function SiteFooter({ signedIn }: { signedIn: boolean }) {
  return (
    <Footer className="site-footer" label="Kith.town">
      {/* The code of conduct is behind sign-in, like the rest of the app. */}
      {signedIn ? <Link to="/coc">Code of conduct</Link> : null}
      {/* The Worker serves the privacy page, so it is a plain link. */}
      <a href="/privacy">Privacy</a>
    </Footer>
  );
}
