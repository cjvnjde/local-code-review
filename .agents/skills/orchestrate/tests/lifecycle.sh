#!/usr/bin/env bash
# Exercise the real hc transport with a disposable checkout and no model calls.
set -euo pipefail

run() { bash skill/scripts/agents.sh "$@"; }

must_fail() {
  if "$@"; then printf 'Expected failure: %s\n' "$*" >&2; exit 1; fi
}

wait_for() {
  local address
  address=$(jq -er '.address' <<<"$1")
  env -u HC_TERMINAL_ID hc wait "$address" --timeout 15 >/dev/null
}

has_outcome() {
  grep -Fxq "$2" ".orchestrate/$HC_TERMINAL_ID/$1.outcome"
}

scenario() {
  export PATH="$PWD/bin:$PATH"
  run init
  local ledger=".orchestrate/$HC_TERMINAL_ID" job acceptance audit
  run spawn scout dry 'Inspect the marker' --dry-run |
    jq -e '.argv | .[0] == "codex" and index("--no-daemon") != null and index("gpt-6-luna") != null'

  job=$(run job paths)
  wait_for "$job"
  has_outcome paths PASS
  test ! -e "$ledger/paths.received"

  run note size=small
  printf '1. Marker exists\n' > "$ledger/requirements.md"
  job=$(run job check)
  wait_for "$job"
  has_outcome check FAIL
  printf 'present\n' > marker
  job=$(run job check)
  wait_for "$job"
  has_outcome check PASS
  job=$(run job paths)
  wait_for "$job"
  grep -Fxq marker "$ledger/paths.received"
  must_fail run verify

  acceptance=$(run spawn acceptance acceptance 'Inspect the marker')
  wait_for "$acceptance"
  has_outcome acceptance MET
  # Simulate an interruption after hc starts the terminal and before the
  # launcher saves the address. Resume must bind the original terminal.
  awk 'BEGIN {FS=OFS="\t"} $1=="acceptance" {$4="pending"} {print}'     "$ledger/children.tsv" > "$ledger/pending.tsv"
  mv "$ledger/pending.tsv" "$ledger/children.tsv"
  run init
  grep -Fxq "$(printf 'acceptance\tacceptance\tcodex\t%s' "$(jq -r .address <<<"$acceptance")")" "$ledger/children.tsv"
  wait_for "$(run spawn reviewer reviewer 'Review the marker')"
  has_outcome reviewer APPROVE
  run verify | tee "$ledger/audit"
  audit=$(sed -n '/^{/,$p' "$ledger/audit")
  wait_for "$audit"
  has_outcome verify OK
  run verify | grep -Fx 'VERIFY OK'

  printf 'edited\n' > marker
  must_fail run send check 'invalid follow-up'
  must_fail run verify
  run recheck acceptance C1
  # Match the fresh result from this turn, even if hc still shows startup idle.
  env -u HC_TERMINAL_ID hc wait "$(jq -r .address <<<"$acceptance")" --timeout 15 >/dev/null
  has_outcome acceptance MET
  grep -Fq 'Recheck C1' "$ledger/acceptance.md"
  must_fail run job check --name reviewer
  run close --all
  run init --new
  test ! -s "$ledger/children.tsv"
  printf 'Herdr lifecycle passed\n'
}

if [[ ${1:-} == --scenario ]]; then
  scenario
  exit
fi

skill=$(cd "$(dirname "$0")/.." && pwd -P)
scratch=$(mktemp -d /tmp/lcr-hc.XXXXXX)
cleanup() {
  hc server stop >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
unset HC_TERMINAL_ID HC_SOCKET ORCH_RUN_ID ORCH_WORKER_NAME ORCH_LEAD_ROOT
export HC_SESSION="lcr-$$"
export XDG_CONFIG_HOME="$scratch/config" XDG_STATE_HOME="$scratch/state" XDG_RUNTIME_DIR="$scratch/runtime"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR" "$scratch/repo/bin"
trap cleanup EXIT
cp -R "$skill" "$scratch/repo/skill"
cd "$scratch/repo"
git init -q
git -c user.name=fixture -c user.email=test@localhost -c commit.gpgsign=false commit --allow-empty -qm baseline

cat >skill/assets/jobs/check.sh <<'JOB'
. "$ORCH_LIB"
step marker test -f marker
finish
JOB
cat >skill/assets/jobs/paths.sh <<'JOB'
# args: touched
printf '%s\n' "$@" > "$ORCH_RUN/paths.received"
JOB
cat >bin/codex <<'CODEX'
#!/usr/bin/env bash
set -eu
if [[ $1 != --no-daemon ]]; then exit 2; fi
case $ORCH_WORKER_NAME in
  acceptance) outcome=MET ;;
  reviewer) outcome=APPROVE ;;
  verify) outcome=OK ;;
  *) exit 2 ;;
esac
report() {
  printf '\033]7501;state=working:app=codex\007'
  printf '## Summary\n\n%s\n' "$1" |
    bash "$ORCH_LEAD_ROOT/skill/scripts/agents.sh" result "$ORCH_WORKER_NAME" "$outcome" 'fixture completed'
  printf '\033]7501;state=done:app=codex\007'
}
report 'Initial result'
while IFS= read -r message; do
  if [[ $message == *Recheck* ]]; then report "$message"; fi
done
CODEX
chmod +x bin/codex

lead=$(hc run --bg --json --no-notify --name lead --cwd "$PWD" -- \
  bash "$PWD/skill/tests/lifecycle.sh" --scenario | jq -er '.address')
hc wait "$lead" --timeout 45 >/dev/null
hc read "$lead" --lines 200 | tee "$scratch/result"
grep -Fq 'Herdr lifecycle passed' "$scratch/result"
