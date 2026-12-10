import { useState, type FormEvent } from "react";
import { useInterestClaim, type Listing } from "../api.ts";
import { GetJarvis } from "./GetJarvis.tsx";
import { SubmitButton } from "./SubmitButton.tsx";

/**
 * The fallback for somebody who fell off Discord sign-in: leave your Discord
 * username and be down as Interested. It's unconfirmed until you sign in with
 * that name (or Kith finds you in the server under it), and whoever runs the
 * game is told either way.
 */
export function InterestByName({ listing }: { listing: Pick<Listing, "kind" | "id"> }) {
  const claim = useInterestClaim(listing);
  const [name, setName] = useState("");

  if (claim.isSuccess) {
    return (
      <p className="notice interest-by-name">
        Thanks, @{claim.data.username}. You're down as Interested, and whoever runs this game has been told. Sign in with
        Discord any time to make it official.
      </p>
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim()) claim.mutate(name);
  }

  return (
    <form className="notice interest-by-name" onSubmit={submit}>
      <label htmlFor={`interest-${listing.kind}-${listing.id}`}>
        Didn't finish signing in? Leave your Discord username and we'll mark you Interested.
      </label>
      <div className="interest-by-name-row">
        <input
          id={`interest-${listing.kind}-${listing.id}`}
          type="text"
          inputMode="text"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="your_discord_name"
          maxLength={33}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <SubmitButton disabled={claim.isPending || !name.trim()}>
          Mark me
        </SubmitButton>
      </div>
      {claim.error ? (
        <>
          <p className="error-text">{claim.error.message}</p>
          <GetJarvis />
        </>
      ) : null}
    </form>
  );
}
