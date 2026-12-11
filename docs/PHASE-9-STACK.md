# Phase 9 — Circles, as a stack

Phase 9 is the first step of making Kith a dashboard for any GM rather than one
group's tool. It is the foundation the plan
([Kith for power GMs](https://claude.ai/artifact/4d1rstRsEW9QXZA8A9h2ZS)) puts under
everything else: the `/v1` API (phase 10), the dashboard (phase 11) and the
managed-table gateways (phase 12) all need to know whose a row is.

The rule, in one sentence: **a circle is one Discord server's space, owned by the
GM who connected it, and every campaign, game, game day and date poll belongs to
exactly one.** (Jrvs, 2026-12-11: "broadly, one circle = one Discord".)

Nothing a user sees changes in this phase. The group Kith runs today becomes the
first circle by backfill, and the suite that passes today passes after every slice.

## Decided

- A circle holds at most one Discord server (`circles.guild_id`, unique, nullable:
  a circle can exist before its server is connected). A GM with three servers has
  three circles.
- Kith stores each circle's owner and organisers itself. A circle with a server can
  still grant organiser by a Discord role, read with the bot token as today. This
  amends the AGENTS.md line "roles come from the bot token"; the last slice says so.
- Co-GMs stay per campaign, as `campaign_members` rows with role `gm`.

## The slices

| Slice | What lands |
| --- | --- |
| `p9/1-circles` | The `circles` table and the first circle, backfilled from today's settings (guild, admin). Its backfill reads settings at migration time, so until `p9/4` moves their readers, every write of the guild or admin setting (`setSetting`, `clearSetting`, the console's `putSetting`) writes the circle in the same batch, and the adopt-ids SQL updates it beside the setting. An admin changed in the minute between the migration and the new Worker going live would slip past, so `p9/3`'s migration copies both again. Nothing else reads it yet. |
| `p9/2-circle-ids` | `circle_id` on `campaigns`, `games`, `game_days` and `date_polls`, backfilled to the first circle. Drizzle fills it with the first circle on insert for now (raw SQL inserts get null until `p9/6`); a poll takes its campaign's or game's circle, and a day it mints takes the poll's. |
| `p9/3-circle-settings` | `circle_settings`, filled from every global key that is a server's. `getSetting`, `setSetting` and the console's Settings read and write the circle (the first unless a caller names another); the server is `circles.guild_id`. Only the Kith calendar's two keys stay global. The old rows stay, unread, until `p9/6`. |
| `p9/4-settings-callers` | Every reader of a circle's key names the row's circle (`circleOf`, `targetCircle`): attendance, sessions, polls, game days, the hub, Discord. The first-circle default comes off `getSetting`; the Kith calendar's keys move to `getGlobalSetting`. The hourly reconcile walks each connected server; an organiser's role is the circle of the row they act on, or of the server a command came from. Views with no row (the console, the site's agenda, the ICS clock, the server door) read `HOME_CIRCLE`, the first. |
| `p9/5-can-act` | `circle_organisers` and one permission function, `canAct`, beside `canSee`. Owner, organisers, the server's organiser role, and a campaign's GMs. It replaces `isOrganiser` (the console gate, the site's organiser flag, naming sessions) and the Discord role checks (`/reschedule`'s new day, the door, Tables played, Canonise). The console answers 503 only when a circle has no owner, organisers or role. Because the owner can now act, the admin setting stops moving the owner: the admin is only who Kith DMs. Nothing writes `circle_organisers` yet but tests: the dashboard's Circle page (phase 11) does. |
| `p9/6-second-circle` | The first-circle insert default comes off: every insert in `src/` names its circle, and `test/circle-inserts.test.ts` fails one that doesn't. The column stays nullable (SQLite can't tighten it in place without a rebuild), and a null still reads as the first circle's, which only tests make. Migration 0031 backfills the last nulls, copies any newer global setting row onto the first circle, and deletes the global rows, so `getSetting` reads the circle alone. A second circle runs through the suite: its sessions post to its own channels on its own server, the reconcile asks each server about its own sessions, and its organisers can't touch the first circle's games, or the other way round. AGENTS.md names the rule. Moved out, to when a second server can be connected (phase 11): a `staging` flag on circles, and a door request per person and circle (today one per person, on `HOME_CIRCLE`'s server). |

Each slice is green on its own. `p9/1`, `p9/2`, `p9/3` and `p9/5` carry migrations; every one is
`ALTER TABLE ADD COLUMN` or a new table, never a rebuild (docs/GOTCHAS.md), and each
foreign key's `ON DELETE` is read back out of the generated SQL.

## What no slice does

- **Open sign-up.** Nobody can make a circle from the site yet. That is phase 14,
  with the public hub.
- **The bot in more than one server.** Commands stay registered on the first
  circle's guild. Global commands come with sign-up.
- **The door per circle.** `server_requests` is keyed by user and stays the first
  circle's. A request to join a different server needs its key widened, and that
  waits for a second real server.
- **Words.** The first circle stays on kith-cms. The D1 path for other circles'
  words arrives with the dashboard.
- **`links`, `pages`, stop signs and suggestions** gain no column: each belongs to a
  campaign or a game day and takes its circle from there.
