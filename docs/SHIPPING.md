# Shipping

How a change gets from a commit to kith.town. Kith follows The Gnar's
`factory:repo-ruleset` ([TheGnarCo/agent-skills](https://github.com/TheGnarCo/agent-skills/tree/main/factory/skills/repo-ruleset))
with **merge `pr`** and **deploy `production`**. The `## Shipping` block in
`AGENTS.md` is the short version and wins where the two differ.

## The path

1. **Locally:** `bun run typecheck`, `bun run test`, then `/code-review` on the
   diff (ideally from a session that didn't write it) until it passes. Then
   `bun review-stamp stamp pass --base <the PR's base>`
   writes an `Agent-Reviewed` trailer on each commit. When the review changed
   the code, the commit body lists each finding and what was done. The
   `pre-push` hook (`.githooks/`, turned on by `bun install`) runs all of this
   but the review.
2. **On the PR:** three checks, all required to merge. They are the shared
   checks from [jrvs-works/ci](https://github.com/jrvs-works/ci) `@v1`, called
   from the `CI` workflow (`required-ci.yml`).
   - `test / Test`: typecheck, tests, the site build and the kith-cms build.
   - `audit / Audit`: `bun audit`, failing only on advisories at `high` or
     above that the PR adds. A weekly `audit / Audit (full)` reports
     everything already on main. Accept one in `.github/audit-allow.txt`.
   - `review / Review`: every commit carries a matching, passing stamp. No
     model runs in CI; it proves a passing review was recorded for that exact
     diff, nothing more.
3. **Merge:** squash, once green. The stack workflow (`.claude/skills/stack`)
   still applies: bottom PR first, and a human reads it.
4. **Deploy:** when the `CI` workflow passes on main (all three checks),
   `deploy.yml` deploys the commit if it is still main's head
   (`bin/deploy`: build, D1 migrations, `wrangler deploy`), then checks
   `HEALTH_URL` answers.
5. **Release:** a verified deploy is tagged `vYYYY.MM.DD` (UTC; a second deploy
   that day is `.2`, then `.3`) and published as a GitHub release with notes
   generated from its PRs. A tag means "this ran in production and answered".
6. **Red main:** `notify-red.yml` posts once when `CI` (Test, Audit or
   Review) or `Deploy` fails on main, and never when green. Whoever broke it fixes or
   reverts it before anything else lands.

## Ways out

| Stuck on | Way out |
|----------|---------|
| A commit without its stamp | review it and `bun review-stamp stamp pass` (on a branch), or `bun review-stamp vouch <sha>` (on main) |
| A bad commit on main | `git revert <sha>` in a PR; a pure revert needs no stamp |
| An advisory you accept | its ID and a `# reason` in `.github/audit-allow.txt` |
| A deploy that went out bad | `bunx wrangler rollback` to the last good version (the release before it), then revert the commit |

Migrations expand, then contract, so the release before runs on the new
schema and a Worker rollback never needs a schema rollback.

## Admin steps (Jrvs)

These need repo admin, which an agent here doesn't have.

1. **Rulesets.** Until 2026-11-21 `default-branch-protection` required a PR and
   `quality-checks`, with no bypass. It was swapped for the factory's two rulesets
   (history lock; PR plus `CI`, `Audit`, `Review` from GitHub Actions,
   squash or rebase only, admins bypass, maintainers bypass only by PR) from a
   checkout of TheGnarCo/agent-skills:

   ```sh
   node factory/skills/repo-ruleset/scripts/ruleset.mjs apply --repo jrvs-works/kith-town \
     --merge pr --deploy production --adopt --dry-run   # look, then drop --dry-run
   ```

   It also restricts the `production` environment to main, sets the workflow
   token to read-only, and turns on Dependabot and secret push protection.
   It doesn't touch the old ruleset (another name), so delete that one too:
   `gh api -X DELETE repos/jrvs-works/kith-town/rulesets/23124853`.
   Done 2026-11-21; the old `quality-checks` job is gone.
   With the move to jrvs-works/ci (2026-12-10) the ruleset's required checks
   change to `test / Test`, `audit / Audit` and `review / Review`, replacing
   `CI`, `Audit` and `Review`. Switch them when that PR merges: a PR without
   the new workflow can't report the new names, and one with it can't report
   the old ones.
2. **Production environment.** Workflow credentials live in the
   `jrvs-works-ci` 1Password Environment, not in GitHub: `CLOUDFLARE_API_TOKEN`,
   `CLOUDFLARE_ACCOUNT_ID` and `SLACK_ALERTS_WEBHOOK_URL`. GitHub holds only
   `OP_SERVICE_ACCOUNT_TOKEN` (the `jrvs-works-ci` service account, read-only on
   that Environment) and the variable `OP_ENVIRONMENT_ID`, both set on the
   jrvs-works org. The `production` environment keeps the variable
   `HEALTH_URL=https://kith.town/healthz`. `.github/scripts/op-env.sh` loads
   the values into a job, masked. The Worker's runtime secrets live there too,
   prefixed `KITH_` (`KITH_DISCORD_BOT_TOKEN` is the Worker's
   `DISCORD_BOT_TOKEN`); each deploy pushes them with
   `.github/scripts/sync-worker-secrets.sh`. Edit them in 1Password, never with
   `wrangler secret put`, or the next deploy overwrites the change.
3. **Red-main alerts.** Add `SLACK_ALERTS_WEBHOOK_URL` to the `jrvs-works-ci`
   Environment. A Discord channel works: create a webhook on it and append
   `/slack` to its URL. Until then the workflow warns and stays green.
4. **Optional:** a tag ruleset on `v*` (no update, no deletion) so a release
   tag can't be moved.
