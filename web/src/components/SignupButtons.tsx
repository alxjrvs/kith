import { useEffect, useRef, useState } from "react";
import { useMe, useSignup, type Listing } from "../api.ts";
import {
  clearSignupParams,
  forgetLeftForSignIn,
  leftForSignIn,
  noteLeftForSignIn,
  pendingSignup,
  signInCancelled,
  signUpThroughSignIn,
} from "../signin.ts";
import { InterestByName } from "./InterestByName.tsx";
import { GetJarvis } from "./GetJarvis.tsx";
import { Button } from "@srdtown/ui/react/button";

const MINE: Record<NonNullable<Listing["mine"]>, string> = {
  in: "You're in",
  waitlisted: "You're on the waitlist",
  interested: "You're interested",
};

/**
 * The one control for joining a table, used on cards and on a game's page.
 * Signed out, "I Want To Play" and "Interested" are the sign-in buttons, and
 * one press is the whole thing: sign-in brings you back to this page and the
 * signup you pressed is made for you. Anybody not in the Kith server is let
 * straight in and shown the invite.
 *
 * Every signup is In or Interested. To change one, you un-sign up and sign up
 * again. Somebody who isn't in the Kith server yet still signs up: their place
 * is held until they're let in, and then this shows their invite.
 */
export function SignupButtons({ listing, big = false }: { listing: Listing; big?: boolean }) {
  const me = useMe().data;
  const signup = useSignup(listing);
  const bigClass = big ? "big" : "";
  const full = listing.capacity !== null && listing.taken >= listing.capacity;

  // Back from Discord with a signup riding along for this listing: make it,
  // once. Read from the address once, since it is cleared straight after.
  const [intent] = useState(() => pendingSignup(listing));
  const [cancelled] = useState(() => intent !== undefined && signInCancelled());
  // Fell off: cancelled on Discord, or back on this page still signed out
  // after leaving for sign-in (the Back button restores the page as it was,
  // so pageshow looks again).
  const [fellOff, setFellOff] = useState(() => cancelled || leftForSignIn(listing));
  const { kind, id } = listing;
  useEffect(() => {
    const look = () => setFellOff(cancelled || leftForSignIn({ kind, id }));
    window.addEventListener("pageshow", look);
    return () => window.removeEventListener("pageshow", look);
  }, [kind, id, cancelled]);
  useEffect(() => {
    if (me?.signedIn) forgetLeftForSignIn();
  }, [me?.signedIn]);
  const finished = useRef(false);
  useEffect(() => {
    if (!intent || !me || finished.current) return;
    finished.current = true;
    if (me.signedIn && listing.open && !listing.mine) signup.mutate(intent);
    clearSignupParams();
  }, [intent, me, listing.open, listing.mine, signup]);

  if (!listing.open) return <span className="pill">Not taking signups</span>;

  if (!me?.signedIn) {
    return (
      <div className="stack" style={{ gap: 8 }}>
        <div className="row">
          <Button
            variant="primary"
            className={bigClass}
            href={signUpThroughSignIn(listing, "in")}
            onClick={() => noteLeftForSignIn(listing)}
          >
            {full ? "I Want To Play (join the waitlist)" : "I Want To Play"}
          </Button>
          <Button
            className={bigClass}
            href={signUpThroughSignIn(listing, "interested")}
            onClick={() => noteLeftForSignIn(listing)}
          >
            Interested
          </Button>
        </div>
        {fellOff ? <InterestByName listing={listing} /> : null}
      </div>
    );
  }

  const error = signup.error ? (
    <div className="notice error">
      <p>{signup.error.message}</p>
      <GetJarvis />
    </div>
  ) : null;
  const invite = me.server === "approved" && me.invite ? (
    <Button variant="primary" className={bigClass} href={me.invite} target="_blank">
      Join the Kith Discord server
    </Button>
  ) : null;
  const busy = signup.isPending && intent ? <p className="muted">Signing you up…</p> : null;

  if (listing.mine) {
    return (
      <div className="stack" style={{ gap: 8 }}>
        <div className="row">
          <span className="pill in">{MINE[listing.mine]}</span>
          <Button className={bigClass} disabled={signup.isPending} onClick={() => signup.mutate("out")}>
            Un-sign up
          </Button>
        </div>
        {busy}
        {listing.held ? (
          <p className="muted">Your spot is saved. You'll be signed up once you're let into the Kith Discord server.</p>
        ) : null}
        {invite ? (
          <>
            <p className="muted">You're in. Join the Kith Discord server and you'll get this game's channel.</p>
            {invite}
          </>
        ) : null}
        {listing.channelUrl ? (
          <Button className={bigClass} href={listing.channelUrl} target="_blank">
            Go to the game's scheduling channel
          </Button>
        ) : null}
        {error}
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row">
        <Button
          variant="primary"
          className={bigClass}
          disabled={signup.isPending}
          onClick={() => signup.mutate("in")}
        >
          {full ? "I Want To Play (join the waitlist)" : "I Want To Play"}
        </Button>
        <Button className={bigClass} disabled={signup.isPending} onClick={() => signup.mutate("interested")}>
          Interested
        </Button>
      </div>
      {busy}
      {invite}
      {error}
    </div>
  );
}
