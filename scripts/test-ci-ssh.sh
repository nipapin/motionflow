#!/usr/bin/env bash
set -euo pipefail

# Test the production script with synthetic credentials and no network access.
work=$(mktemp -d)
trap 'rm -f "$work/calls" "$work/output" "$work/log"; rmdir "$work"' EXIT
export RUNNER_TEMP="$work" GITHUB_OUTPUT="$work/output" DEPLOY_HOST=example.invalid
export DEPLOY_SSH_KEY=fixture DEPLOY_KNOWN_HOSTS=fixture
export RELEASE_ID=0000000000000000000000000000000000000000-1-1

ssh() {
  [[ " $* " == *" StrictHostKeyChecking=yes "* && " $* " == *" ConnectionAttempts=2 "* ]] || exit 91
  if [[ " $* " == *" -MNf "* ]]; then
    echo connect >> "$RUNNER_TEMP/calls"
    case "$SCENARIO" in
      timeout) printf 'ssh: connect to host example.invalid port 22: Connection timed out\r\n' >&2; return 255 ;;
      key) echo 'Permission denied (publickey).' >&2; return 255 ;;
      host) echo 'Host key verification failed.' >&2; return 255 ;;
    esac
    return 0
  fi
  case "${!#}" in
    true) echo check ;;
    "cd /webhook-reciever"*) echo notify ;;
    "mkdir -p "*) echo mkdir ;;
    "bash "*) echo install; if [[ $SCENARIO == installer ]]; then return 255; fi ;;
    *) exit 92 ;;
  esac >> "$RUNNER_TEMP/calls"
}
scp() {
  echo upload >> "$RUNNER_TEMP/calls"
  if [[ $SCENARIO == upload ]]; then return 1; fi
}
node() { echo fixture; }
export -f ssh scp node

verify() {
  local status=0
  : > "$work/calls"
  : > "$work/output"
  GITHUB_JOB="$1" SCENARIO="$2" bash deploy/ci-ssh.sh "$3" >"$work/log" 2>&1 || status=$?
  if [[ $status != "$4" || $(cat "$work/output") != "$5" || $(paste -sd, "$work/calls") != "$6" ]]; then
    echo "Unexpected result for $1 $2 $3 (exit $status)" >&2
    cat "$work/log" "$work/output" "$work/calls" >&2
    exit 1
  fi
}
verify primary timeout deploy 0 retry=true connect
verify fallback timeout deploy 255 '' connect
verify telegram timeout notify 0 retry=true connect
verify telegram_fallback timeout notify 255 '' connect
verify telegram_fallback ok notify 0 '' connect,notify
verify build timeout notify 255 '' connect
verify primary key deploy 255 '' connect
verify primary host deploy 255 '' connect
verify primary ok check 0 '' connect,check
verify primary ok deploy 0 '' connect,notify,mkdir,upload,install
verify fallback ok deploy 0 '' connect,notify,mkdir,upload,install
verify primary upload deploy 1 '' connect,notify,mkdir,upload
verify primary installer deploy 255 '' connect,notify,mkdir,upload,install
echo 'SSH delivery checks passed.'
