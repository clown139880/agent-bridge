#!/usr/bin/env bash
# Seal the OpenBao init output (root token and recovery keys) under a passphrase only the
# owner knows, then remove the plaintext (docs/secrets-design.zh.md §7). Run once,
# interactively, by the owner:
#   ssh -t root@<host> /root/agent-bridge/scripts/openbao-escrow.sh
# The passphrase is read from the terminal, never cached by gpg-agent, and never stored.
set -euo pipefail

src=${1:-/root/.local/state/openbao/init.json}
escrow=${OPENBAO_ESCROW:-/root/.local/state/openbao/escrow.json.gpg}
export BAO_ADDR=${OPENBAO_ADDR:-http://127.0.0.1:8200}
die() { echo "$*" >&2; exit 1; }

[ -t 0 ] || die "run this from an interactive terminal (ssh -t)"
[ -s "$src" ] || die "$src not found"
[ ! -e "$escrow" ] || die "$escrow already exists; remove it first to re-seal"
root=$(jq -er .root_token "$src") || die "$src has no root_token"
BAO_TOKEN=$root bao token lookup >/dev/null 2>&1 || die "the root token in $src does not work; not sealing it"

read -rsp "Passphrase (12+ characters): " pass; echo
[ "${#pass}" -ge 12 ] || die "too short"
read -rsp "Again: " again; echo
[ "$pass" = "$again" ] || die "passphrases differ"

umask 077
gpg --batch --yes --quiet --no-symkey-cache --passphrase-fd 3 --symmetric --cipher-algo AES256 \
  --s2k-mode 3 --s2k-digest-algo SHA512 --s2k-count 65011712 --output "$escrow.tmp" "$src" 3< <(printf '%s' "$pass")
# Decrypt it back before the plaintext goes.
check=$(gpg --batch --quiet --no-symkey-cache --passphrase-fd 3 --decrypt "$escrow.tmp" 3< <(printf '%s' "$pass") | jq -r .root_token)
[ "$check" = "$root" ] || { rm -f "$escrow.tmp"; die "verification failed; nothing changed"; }
mv "$escrow.tmp" "$escrow"
shred -u "$src"
echo "sealed into $escrow; $src removed"
echo "export everything later with: $(dirname "$(realpath "$0")")/openbao-break-glass.sh"
