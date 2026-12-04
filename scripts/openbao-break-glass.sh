#!/usr/bin/env bash
# Break glass: unlock the escrowed root token with the owner's passphrase and write every
# KV secret to one JSON file ({"path": {"KEY": "value"}}), 0600. Needs no agent and no
# other token (docs/secrets-design.zh.md §7):
#   ssh -t root@<host> /root/agent-bridge/scripts/openbao-break-glass.sh [output file]
set -euo pipefail

escrow=${OPENBAO_ESCROW:-/root/.local/state/openbao/escrow.json.gpg}
addr=${OPENBAO_ADDR:-http://127.0.0.1:8200}
mount=${OPENBAO_KV_MOUNT:-kv}
out=${1:-/root/openbao-export-$(date +%Y%m%d-%H%M%S).json}
die() { echo "$*" >&2; exit 1; }

[ -t 0 ] || die "run this from an interactive terminal (ssh -t)"
[ -s "$escrow" ] || die "$escrow not found"
curl -fsS --max-time 5 "$addr/v1/sys/health" >/dev/null || die "OpenBao at $addr is not answering (systemctl status openbao)"

read -rsp "Passphrase: " pass; echo
root=$(gpg --batch --quiet --no-symkey-cache --passphrase-fd 3 --decrypt "$escrow" 3< <(printf '%s' "$pass") | jq -er .root_token) \
  || die "wrong passphrase or damaged $escrow"
unset pass

# The token goes in on stdin, never on a command line.
get() { printf 'X-Vault-Token: %s\n' "$root" | curl -fsS --max-time 10 -H @- "$addr/v1/$1"; }
paths=()
walk() {
  local key keys
  mapfile -t keys < <(get "$mount/metadata/$1?list=true" | jq -r '.data.keys[]')
  for key in "${keys[@]}"; do
    if [[ $key == */ ]]; then walk "$1$key"; else paths+=("$1$key"); fi
  done
}
walk ""

umask 077
for path in "${paths[@]}"; do
  get "$mount/data/$path" | jq --arg path "$path" '{($path): .data.data}'
done | jq -s 'add // {}' > "$out"
echo "$(jq 'length' "$out") secrets written to $out (0600); delete it when you are done"
