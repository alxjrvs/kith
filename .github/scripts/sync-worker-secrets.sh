#!/usr/bin/env bash
# Pushes a Worker's runtime secrets from the jrvs-works-ci 1Password Environment,
# so 1Password is where they are edited and every deploy re-applies them.
#
#   .github/scripts/sync-worker-secrets.sh <PREFIX> [wrangler args...]
#
# Every Environment key named <PREFIX><NAME> becomes the Worker secret <NAME>
# (KITH_DISCORD_BOT_TOKEN -> DISCORD_BOT_TOKEN), in one `wrangler secret bulk`.
# Keys without the prefix (the deploy's own credentials) are never sent. With
# no prefixed key at all it warns and changes nothing, so a Worker whose
# secrets are still set by hand keeps them. Values are masked and never printed.
# Needs the 1Password CLI, OP_SERVICE_ACCOUNT_TOKEN, OP_ENVIRONMENT_ID and the
# Cloudflare credentials wrangler reads.
set -euo pipefail
prefix="${1:?name the key prefix, e.g. KITH_}"
shift
: "${OP_SERVICE_ACCOUNT_TOKEN:?set the OP_SERVICE_ACCOUNT_TOKEN secret}"
: "${OP_ENVIRONMENT_ID:?set the OP_ENVIRONMENT_ID variable}"
export PREFIX="$prefix"
file="$(mktemp)"
trap 'rm -f "$file"' EXIT
# --no-masking: op would otherwise rewrite the ::add-mask:: lines.
op run --no-masking --environment "$OP_ENVIRONMENT_ID" -- node -e '
  const p = process.env.PREFIX, out = {};
  for (const [k, v] of Object.entries(process.env))
    if (k.startsWith(p) && k.length > p.length && v) {
      for (const line of v.split("\n")) if (line) console.log(`::add-mask::${line}`);
      out[k.slice(p.length)] = v;
    }
  require("fs").writeFileSync(process.argv[1], JSON.stringify(out));
' "$file"
# Read it as JSON: require() would parse the extension-less temp file as JavaScript.
names="$(node -e 'const fs = require("fs"); console.log(Object.keys(JSON.parse(fs.readFileSync(process.argv[1], "utf8"))).sort().join(" "))' "$file")"
if [ -z "$names" ]; then
  echo "::warning title=Worker secrets::No ${prefix}* keys in the 1Password Environment, so the Worker keeps the secrets it has."
  exit 0
fi
echo "Syncing Worker secrets: $names"
bunx wrangler secret bulk "$file" "$@"
