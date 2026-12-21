#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${DEPLOY_HOST:?}" "${DEPLOY_SSH_KEY:?}" "${DEPLOY_KNOWN_HOSTS:?}"
[[ "$DEPLOY_HOST" =~ ^[a-zA-Z0-9.-]+$ ]]
work=$(mktemp -d "$RUNNER_TEMP/mf-ssh.XXXXXX")
key="$work/key"
known="$work/known"
socket="$work/control"
target="root@$DEPLOY_HOST"
cleanup() {
  if [[ -S "$socket" ]]; then
    ssh -S "$socket" -O exit "$target" >/dev/null 2>&1 || true
  fi
  rm -f "$key" "$known" "$socket" "$work/connect.log"
  rmdir "$work"
}
trap cleanup EXIT
printf '%s\n' "$DEPLOY_SSH_KEY" > "$key"
printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > "$known"
opts=(-i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$known" -o ConnectTimeout=15 -o ConnectionAttempts=2
  -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
notify() {
  local payload
  payload=$(node --input-type=module -e 'import { createRunPayload } from "./deploy/lib/run-payload.mjs"; console.log(Buffer.from(JSON.stringify(createRunPayload())).toString("base64"))') || return 1
  ssh "${opts[@]}" "$target" "cd /webhook-reciever && flock -w 60 /root/motionflow-ci/telegram-notify.lock node --env-file=.env /root/motionflow-ci/notify-server.mjs '$payload'"
}
case "${1:-}" in
  notify|check) ;;
  deploy) [[ "$RELEASE_ID" =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]] ;;
  *) echo 'Expected notify, check or deploy' >&2; exit 1 ;;
esac

# Fail over only while opening the transport. No remote command has run yet.
opts+=(-o "ControlPath=$socket")
if LC_ALL=C ssh "${opts[@]}" -MNf -o ControlPersist=90 "$target" 2>"$work/connect.log"; then
  echo 'SSH connection established.'
else
  status=$?
  cat "$work/connect.log" >&2
  if [[ ( ${GITHUB_JOB:-} == primary || ${GITHUB_JOB:-} == telegram ) && $status == 255 ]] &&
      grep -Eq '^ssh: connect to host .* port 22: (Connection timed out|No route to host|Network is unreachable)[[:space:]]*$' "$work/connect.log"; then
    echo '::warning::SSH unreachable from this runner. Retrying once on a fresh runner.'
    echo 'retry=true' >> "$GITHUB_OUTPUT"
    exit 0
  fi
  exit "$status"
fi

if [[ "$1" == notify ]]; then
  notify
  exit 0
elif [[ "$1" == check ]]; then
  ssh "${opts[@]}" "$target" true
  echo 'Authenticated SSH command succeeded. No deployment requested.'
  exit 0
fi

NOTIFY_STATUS=deploying notify || echo '::warning::Could not update the deployment notification.'
incoming="/root/motionflow-deploy/incoming/$RELEASE_ID"
ssh "${opts[@]}" "$target" "mkdir -p '$incoming'"
scp "${opts[@]}" release-artifacts/* "$target:$incoming/"
ssh "${opts[@]}" "$target" "bash '$incoming/install-release.sh' '$RELEASE_ID'"
