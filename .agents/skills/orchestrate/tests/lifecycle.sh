#!/usr/bin/env bash
# Exercise orchestration with local fixtures and native tool payloads.
set -euo pipefail
skill=$(cd "$(dirname "$0")/.." && pwd -P)
repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
cp -R "$skill" "$repo/skill"
cd "$repo"
git init -q
git -c user.name=fixture -c user.email=test@localhost -c commit.gpgsign=false commit --allow-empty -qm baseline
export ORCH_RUN_ID=lifecycle
run() { bash skill/scripts/agents.sh "$@"; }
must_fail() {
  if "$@"; then printf 'Expected failure: %s\n' "$*" >&2; exit 1; fi
}

cat >skill/assets/jobs/check.sh <<'JOB'
. "$ORCH_LIB"
step marker test -f marker
finish
JOB
cat >skill/assets/jobs/paths.sh <<'JOB'
# args: touched
printf '%s\n' "$@" > "$ORCH_RUN/paths.received"
JOB

run init
run job paths
test ! -e .orchestrate/lifecycle/paths.received
run note size=small
printf 'Marker exists\n' > .orchestrate/lifecycle/requirements.md
must_fail run job check
touch marker
run job check
run job paths
grep -Fxq marker .orchestrate/lifecycle/paths.received
must_fail run verify
for role in acceptance reviewer; do
  run spawn "$role" "$role" 'Inspect the marker' | jq -e '.fork_turns == "none"'
  run bind "$role" "/root/$role"
done
run result acceptance MET <<< '## Summary — marker exists.'
run result reviewer APPROVE <<< '## Summary — change reviewed.'
run verify >.orchestrate/lifecycle/audit-dispatch
run result verify BLOCKED <<< 'Native dispatch failed.'
run verify | sed -n '/^{/,$p' | jq -e '.model == "gpt-6-luna"'
run bind verify /root/verify
run result verify OK <<< '## Summary — evidence matches.'
run verify | grep -Fx 'VERIFY OK'

printf 'edited\n' >marker
must_fail run send check 'invalid follow-up'
must_fail run verify
run recheck reviewer F1 | jq -e '.target == "/root/reviewer"'
run result reviewer APPROVE <<< '## Summary — rechecked F1.'
run close reviewer
must_fail run job check --name reviewer
run close --all
run init --new
