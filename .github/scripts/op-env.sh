#!/usr/bin/env bash
# Copies the variables named in KEYS from a 1Password Environment into the job's
# environment, masked in the log. Needs the 1Password CLI, OP_SERVICE_ACCOUNT_TOKEN
# (a service account with read access to the Environment) and OP_ENVIRONMENT_ID.
# A missing token, Environment or key fails the step: a deploy without its
# credentials is red, never a silent skip.
set -euo pipefail
: "${OP_SERVICE_ACCOUNT_TOKEN:?set the OP_SERVICE_ACCOUNT_TOKEN secret}"
: "${OP_ENVIRONMENT_ID:?set the OP_ENVIRONMENT_ID variable}"
: "${KEYS:?name the variables to load in KEYS}"
export KEYS
# --no-masking: op would otherwise rewrite the ::add-mask:: lines it prints.
op run --no-masking --environment "$OP_ENVIRONMENT_ID" -- bash -c '
  set -euo pipefail
  for k in $KEYS; do
    v="${!k-}"
    if [ -z "$v" ]; then
      echo "::error title=1Password::$k is missing from the Environment"
      exit 1
    fi
    echo "::add-mask::$v"
    printf "%s=%s\n" "$k" "$v" >> "$GITHUB_ENV"
  done'
