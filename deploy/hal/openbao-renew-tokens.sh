#!/usr/bin/env bash
# Renew every OpenBao service token in /etc/agent-bridge (openbao-*.token). The tokens
# are periodic (docs/secrets-design.zh.md §6): each renew-self resets the TTL to the
# period, and a token left unrenewed past it expires for good. Run daily by
# openbao-token-renew.timer. Prints only the file name and the new TTL, never a token.
set -uo pipefail

addr=${OPENBAO_ADDR:-http://127.0.0.1:8200}
dir=${OPENBAO_TOKEN_DIR:-/etc/agent-bridge}
failed=0
shopt -s nullglob
for file in "$dir"/openbao-*.token; do
  # The header goes in on stdin, so the token never appears in a process listing.
  ttl=$(printf 'X-Vault-Token: %s\n' "$(tr -d '[:space:]' < "$file")" \
    | curl -fsS --max-time 10 -H @- -X POST -d '{}' "$addr/v1/auth/token/renew-self" \
    | jq -er '.auth.lease_duration') || { echo "$(basename "$file"): renew failed" >&2; failed=1; continue; }
  echo "$(basename "$file"): ttl ${ttl}s"
done
exit "$failed"
