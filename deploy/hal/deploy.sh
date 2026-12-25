#!/usr/bin/env bash
# Deploy the HAL Control Plane and Bridge from this checkout: fast-forward to
# origin/main, compile, and restart both services.
#
# Any agent may run this unattended, including one hosted by the Bridge it is about
# to restart: every step before the restart is non-disruptive, and the restart is
# queued in systemd (--no-block), so it completes even though it ends the caller's
# session. Once up, the Control Plane sends its control_plane.up webhook (relayed to
# the notification room) and advertises its version to the rest of the fleet.
#
# An agent hosted by the HAL Bridge is continued afterwards: just before the
# restart this leaves a post-deploy intent naming its session
# (AGENT_BRIDGE_SESSION_ID, else CLAUDE_CODE_SESSION_ID), and once the Bridge
# registers on the deployed version the Control Plane sends that session a turn
# saying so, with the --note it left. That turn finishes the work and reports.
#
# Usage: deploy/hal/deploy.sh [--force] [--note TEXT] [--frontend-only]
#   --force          restart even when up to date
#   --note TEXT      what the continued session should verify or finish
#   --frontend-only  update Control Center / canvas pages without restarting services.
#                    Canvas assets need no build. Refused if anything since the
#                    running commit changes backend code or other runtime files.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
branch=main
units=(agent-control-plane.service agent-bridge-hal.service)
# The central model gateway joins the units only on machines that configure it (docs/model-gateway-design.zh.md §9).
gateway_env=/etc/agent-bridge/model-gateway.env
gateway_enabled=false
if [ -f "$gateway_env" ] && grep -qs '^MODEL_REGISTRY=/' "$gateway_env"; then
  gateway_enabled=true
  # First in the array: systemctl handles arguments one at a time, and restarting the Bridge ends
  # this script when it is hosted there, so the gateway must be queued before CP and the Bridge.
  units=(agent-model-gateway.service "${units[@]}")
fi
gateway_port=$( { sed -n 's/^MODEL_GATEWAY_PORT=//p' "$gateway_env" 2>/dev/null || true; } | tail -n 1)
gateway_port=${gateway_port:-8788}
# Installed and enabled alongside the services, never restarted by a deploy.
timers=(openbao-token-renew.timer)
marker=${AGENT_BRIDGE_DEPLOYED_MARKER:-/var/lib/agent-bridge/deployed-commit}
health_url=${AGENT_BRIDGE_HEALTH_URL:-http://127.0.0.1:8787/health}
# Drop-in left by the retired release-symlink deploy; it pins the Bridge to /opt.
legacy_dropins=(/etc/systemd/system/agent-bridge-hal.service.d/release.conf)
intents=${AGENT_BRIDGE_POST_DEPLOY_DIR:-$(dirname "$marker")/post-deploy}
bridge_env=/etc/agent-bridge/bridge.env
force=false
note=""
frontend_only=false
while [ $# -gt 0 ]; do
  case "$1" in
    --force) force=true ;;
    --frontend-only) frontend_only=true ;;
    --note) [ $# -ge 2 ] || { echo "[deploy] --note needs a value" >&2; exit 2; }; note=$2; shift ;;
    *) echo "[deploy] unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

log() { echo "[deploy] $*"; }
die() { echo "[deploy] $*" >&2; exit 1; }

exec 9>"${AGENT_BRIDGE_DEPLOY_LOCK:-/run/lock/agent-bridge-deploy.lock}"
flock -n 9 || die "another deploy is running"

cd "$repo"
[ "$(git branch --show-current)" = "$branch" ] || die "checkout is not on $branch"
if [ -n "$(git status --porcelain)" ]; then
  git status --short >&2
  die "checkout is dirty; refusing to deploy"
fi

previous=$(git rev-parse HEAD)
git fetch --quiet origin "$branch"

if "$frontend_only"; then
  # Checked before fast-forwarding, against what the services run (earlier
  # frontend-only deploys leave the marker), so a refusal leaves the checkout as it was.
  target=$(git rev-parse "origin/$branch")
  running=$(cat "$marker" 2>/dev/null) || die "no deployed-commit marker; run a full deploy"
  others=$(git diff --name-only "$running" "$target" \
    | grep -Ev '^(apps/control-center/|apps/control-plane/public/canvas/|tests/|docs/)|\.md$' | grep -vx package.json || true)
  # The root package.json may change only its version (the page shows it).
  if git diff -U0 "$running" "$target" -- package.json | grep -E '^[-+] ' | grep -qv '"version":'; then
    others="$others package.json"
  fi
  [ -z "$others" ] || die "not frontend-only since $running (services would run stale code); changed: $(echo $others)"
  canvas_changed=false
  git diff --quiet "$running" "$target" -- apps/control-plane/public/canvas/ || canvas_changed=true
  if "$canvas_changed"; then
    git show "$target:apps/control-plane/public/canvas/page.js" | node --check \
      || die "canvas JavaScript is invalid; checkout unchanged"
  fi
  git merge --ff-only --quiet "origin/$branch"
  # A canvas-only update is already live after the fast-forward; it needs neither
  # the Control Center build nor dependency installation.
  if ! "$canvas_changed" || ! git diff --quiet "$running" "$target" -- apps/control-center/; then
    if [ ! -d node_modules ] || ! git diff --quiet "$previous" "$target" -- pnpm-lock.yaml; then
      CI=true pnpm install --frozen-lockfile --filter '!dsh-agent-control-plugin'
    fi
    # Build beside the live dist and swap it in, so requests never see a half-written build.
    dist=apps/control-center/dist
    rm -rf "$dist.next" "$dist.prev"
    pnpm --filter @agent-bridge/control-center exec sh -c 'tsc --noEmit && vite build --outDir dist.next --emptyOutDir' \
      || die "frontend build failed; the live Control Center is unchanged"
    [ -d "$dist" ] && mv "$dist" "$dist.prev"
    mv "$dist.next" "$dist"
    rm -rf "$dist.prev"
    entry=$(grep -o '/control/assets/[^"]*\.js' "$dist/index.html" | head -n 1)
    served=$(curl -fsS --max-time 5 "${health_url%/health}/control/sessions" | grep -o '/control/assets/[^"]*\.js' | head -n 1 || true)
    [ -n "$entry" ] && [ "$served" = "$entry" ] || die "built $entry but the Control Plane serves ${served:-nothing}"
    log "Control Center is live: $entry"
  fi
  if "$canvas_changed"; then
    for asset in index.html page.css page.js; do
      path="/canvas/assets/$asset"
      # The HTML route only needs a syntactically valid ID; this creates no canvas.
      [ "$asset" != index.html ] || path=/canvas/cv_00000000000000000000000000000000/
      expected=$(sha256sum "apps/control-plane/public/canvas/$asset")
      served=$(curl -fsS --max-time 5 "${health_url%/health}$path" | sha256sum) || die "unable to verify canvas $asset"
      [ "${expected%% *}" = "${served%% *}" ] || die "canvas $asset does not match the published file"
    done
    log "canvas HTML/CSS/JS are live; no canvas build needed"
  fi
  log "frontend $(node -p 'require("./package.json").version') ($target) is live; services untouched at $running"
  exit 0
fi

git merge --ff-only --quiet "origin/$branch"
target=$(git rev-parse HEAD)
if ! "$force" && [ "$(cat "$marker" 2>/dev/null)" = "$target" ]; then
  log "already running $target"
  exit 0
fi

# Only the services are installed and compiled; the DSH plugin is not used on HAL.
build() {
  if [ ! -d node_modules ] || ! git diff --quiet "$1" "$2" -- pnpm-lock.yaml; then
    CI=true pnpm install --frozen-lockfile --filter '!dsh-agent-control-plugin'
  fi
  pnpm exec tsc -b --pretty false || return $?
  node --check apps/control-plane/public/canvas/page.js || return $?
  pnpm --filter @agent-bridge/control-center build
}

if ! build "$previous" "$target"; then
  log "build of $target failed; checkout and build output retained for investigation"
  die "deploy aborted; services were not restarted"
fi

reload=false
for unit in "${units[@]}" "${timers[@]}" "${timers[@]/%.timer/.service}"; do
  cmp -s "deploy/systemd/$unit" "/etc/systemd/system/$unit" && continue
  install -m 0644 "deploy/systemd/$unit" "/etc/systemd/system/$unit"
  log "installed $unit"
  reload=true
done
for dropin in "${legacy_dropins[@]}"; do
  [ -e "$dropin" ] || continue
  rm -f "$dropin"
  log "removed $dropin"
  reload=true
done
"$reload" && systemctl daemon-reload
for timer in "${timers[@]}"; do
  systemctl is-enabled --quiet "$timer" && continue
  systemctl enable --now "$timer"
  log "enabled $timer"
done
if [ "$gateway_enabled" = true ]; then
  systemctl is-enabled --quiet agent-model-gateway.service || systemctl enable agent-model-gateway.service
  # Start it right away too: the queued restart below can be interrupted when a caller hosted by
  # the Bridge is terminated, and a freshly enabled unit must not be left inactive.
  systemctl is-active --quiet agent-model-gateway.service || systemctl start agent-model-gateway.service
  log "model gateway is enabled (port $gateway_port)"
fi
# 0.7 replaced abctl (packages/cli) with /mcp/bridge; drop the link this script used to create.
if [ "$(readlink /usr/local/bin/abctl 2>/dev/null)" = "$repo/packages/cli/bin/abctl" ]; then
  rm -f /usr/local/bin/abctl
  log "removed /usr/local/bin/abctl"
fi

version=$(node -p 'require("./package.json").version')
bridge_version=$(node -p 'require("./apps/bridge/package.json").version')
# The commit the services were running, which HEAD before the fast-forward is not
# when the release was committed in this checkout.
running=$(cat "$marker" 2>/dev/null || echo "$previous")
mkdir -p "$(dirname "$marker")"
echo "$target" > "$marker"

# A caller hosted by the Bridge is terminated by the restart; it is continued by a
# post-deploy turn instead. Anyone else waits for the services and reports.
hosted=false
grep -q "/agent-bridge-hal.service" /proc/self/cgroup && hosted=true
if "$hosted"; then
  session=${AGENT_BRIDGE_SESSION_ID:-}
  native=${CLAUDE_CODE_SESSION_ID:-}
  if [ -n "$session$native" ]; then
    machine=$(sed -n 's/^MACHINE_ID=//p' "$bridge_env" 2>/dev/null | tail -n 1)
    mkdir -p "$intents"
    intent="$intents/$(date +%s)-$$.json"
    SESSION="$session" NATIVE="$native" MACHINE="${machine:-$(hostname)}" VERSION="$version" BRIDGE_VERSION="$bridge_version" COMMIT="$target" \
      PREVIOUS="$running" NOTE="$note" node -e '
        const e = process.env, out = { machineId: e.MACHINE, version: e.VERSION, bridgeVersion: e.BRIDGE_VERSION, commit: e.COMMIT,
          previousCommit: e.PREVIOUS, note: e.NOTE || undefined, createdAt: Date.now() };
        if (e.SESSION) out.sessionId = e.SESSION; else out.nativeSessionId = e.NATIVE;
        process.stdout.write(JSON.stringify(out));' > "$intent.tmp"
    mv "$intent.tmp" "$intent"
    log "this session (${session:-native $native}) is continued once ${machine:-the Bridge} runs Bridge $bridge_version"
  else
    log "no session id in the environment; nobody will be told when the deploy is up"
  fi
fi
log "restarting ${units[*]} for $version ($target)"
systemctl restart --no-block "${units[@]}"
"$hosted" && exit 0
for _ in $(seq 1 30); do
  sleep 2
  if systemctl is-active --quiet "${units[@]}" && curl -fsS --max-time 2 "$health_url" >/dev/null 2>&1 \
    && { [ "$gateway_enabled" != true ] || curl -fsS --max-time 2 "http://127.0.0.1:$gateway_port/health" >/dev/null 2>&1; }; then
    log "deployed $version ($target)"
    exit 0
  fi
done
systemctl --no-pager --lines=20 status "${units[@]}" >&2 || true
die "services did not become healthy within 60s"
