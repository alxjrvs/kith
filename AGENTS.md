# AGENTS.md

For every agent working here: Claude Code sessions, cloud threads, routines, bots.
`CLAUDE.md` is a one-line `@AGENTS.md` shim; edit this file, never the shim.

Read [issue #1](https://github.com/jrvs-works/kith-town/issues/1) first. It is the specification,
and the phase epics below it are the ordered work. This file is the short version of the
rules that are easy to violate by accident.

## Invariants

- **Messages are send-only.** Never call the channel message-edit endpoint. The only write
  to an existing message is `UPDATE_MESSAGE` (type 7) as the response to an interaction
  that came *from* that message. The one exception is the cutover strip-components step.
- **Kith's database is the source of truth.** Discord and Google are projections. Never
  read state back out of a Discord message.
- **Words live in EmDash; state lives in D1.** Every word a visitor reads (game copy,
  characters, knowledge pages, links, the site's own copy) is written in kith-cms
  (`cms/`, admin at admin.kith.town) and read over the `CMS` service binding.
  Anything a rule reads (rosters, attendance, schedules, signups, visibility of a
  table) stays in D1. A game is born in EmDash; its D1 row follows it. The
  exceptions are words people write on the site, because they can't reach the CMS:
  a player's own character, kept on their roster row, and a session's episode name,
  given by its GM afterwards and kept on the session row. `docs/CMS.md`.
- **Discord is the only identity system.** `identify` scope only; never request `guilds`.
  Who may run a circle is `canAct` (`src/hub/visibility.ts`) and nothing else: its owner
  and organisers, which Kith stores, its server's organiser role, read with the bot token
  or off a signed interaction, and a campaign's GMs for that campaign. Beside it, only
  the person an ask was sent to (a day's host, the GM a door request was DMed to, a
  poll's opener) may answer that one ask.
- **A row knows its circle.** Every campaign, game, game day and date poll names its
  circle when it is made (`test/circle-inserts.test.ts` holds it), and reads only its own
  circle's settings: `circleOf(row)`, `targetCircle(target)`. A view with no row reads
  `HOME_CIRCLE`. One circle's organisers never act on another's games (`canAct`).
- **The command surface is four commands.** Administration belongs in the console. If a new
  command seems necessary, that is a sign the console needs a page.
- **Signups attach to campaigns at formation and to game days — never to an individual
  session.** Enforced by a CHECK constraint.
- **Once a campaign has a roster, attendance is unanimous.** Silence is in, and one
  `out` from a roster member puts the evening on hold. Kith then DMs the GM, and
  nothing reaches the table until the GM picks: call it off, or find another date
  (a date poll). Kith never cancels on its own. `src/sessions/gm-call.ts`. A quorum is what a table still being *found* is measured by: a
  forming campaign, a game day. `campaigns.quorum` is the opt-out and the only one,
  and which rule applies is derived in `src/attendance/quorum.ts` rather than stored.
  Nothing else may decide it a second way.
- **Admin goes by DM; players read the channel.** Anything only whoever runs a game acts
  on (the can't-make-it call, letting somebody in, the register and recap, a stop sign
  or suggestion for them) is DMed to that person: the campaign's GM, the day's host, or
  the admin in Settings (`src/discord/admin-dm.ts`). The bot DMs nobody else. Closed
  DMs fall back to the approvals channel or the thread, never in front of the table.
- **Never write to the user's Social calendar.** Kith writes only to the Kith calendar.
- **Test games never reach prod.** A campaign or game marked `staging` posts only to the
  Staging channels, stays off Google and server-wide events, and is organisers-only on the
  site. Every read of the scheduling channel goes through `src/projection/staging.ts`.
- **No needless scrolling** (Jrvs): a page scrolls only when its content demands it. On a short page
  the footer sits at the foot of the screen (`#root` is a screen-tall column), in the flow, never fixed.
- Every component id goes through `src/discord/custom-id.ts`. Unknown ids must degrade to
  the retired-post response, never to "interaction failed".

## Shape

One Worker, three entry points: HTTP (interactions + console + ICS), a queue consumer
(outbound projection), and cron (the clock). Time-based work lives in the D1 `jobs` table,
not in a queue, so it can be inspected and re-run.

Domain tables arrive with the phase that uses them — don't add schema ahead of the phase.

## Build & validation

Bun runs everything. The pre-push hook (`.githooks/pre-push`, turned on by `bun install`)
runs the typecheck, the tests and the Review check.

```bash
bun install
bun run dev          # the Worker on wrangler dev
bun run dev:web      # the site (web/)
bun run typecheck    # Worker, web and cms
bun run test         # builds the site, then vitest
```

## Agent tooling

- Skills in `.claude/skills/`: `stack` (cut a phase as stacked PRs) and `cutover`
  (phase 0's one-sitting cutover).
- No MCP servers are declared. Prefer a hosted connector (a remote endpoint added by
  URL) to a local stdio server, and keep any secret it needs in 1Password under
  `op://JrvsWorks/kith-*`, never in the repo.
- Review runs on the owner's machine with `/code-review`, never on a model token in
  CI. CI's `review / Review` check only verifies the stamp `bun review-stamp` writes.

## How work lands

A phase is cut as a stack of small PRs, reviewed and merged bottom-first:
`.claude/skills/stack/SKILL.md` is the workflow, `docs/PHASE-1-STACK.md` is phase 1's
slicing, and `bun run stack -- status p1` is where the chain's state lives.

## Shipping

- Ruleset: factory:repo-ruleset (this block wins where it differs)
- Merge: pr. Every change reaches main by a squash-merged PR with `test / Test`, `audit / Audit` and `review / Review` green (jrvs-works/ci@v1)
- Deploy: production. A green main deploys and is tagged `vYYYY.MM.DD[.N]` as a GitHub release
- Always a PR: everything, including `.github/`
- Before pushing: tests, main green, /code-review, then
  `bun review-stamp stamp pass --base origin/main`. Never stamp without the review
- Red main: notify-red.yml alerts the channel in `SLACK_ALERTS_WEBHOOK_URL` (kept in the jrvs-works-ci 1Password Environment); fix or revert before landing anything else
