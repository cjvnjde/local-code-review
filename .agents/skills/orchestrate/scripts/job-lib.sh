# Source from assets/jobs/*.sh. Under agents.sh job, stdout and stderr go to
# ORCH_LOG, and notes also go to the report's Summary. Direct runs print to stdout.
# step <label> <command...> records each result and continues on failure.
# finish exits with the aggregate verdict. Exit 3 denotes an unconfigured job.
ORCH_STEPS=0
ORCH_FAILED=0

note() {
  printf '%s\n' "$*"
  if [[ -n ${ORCH_SUMMARY:-} ]]; then printf '%s\n' "$*" >>"$ORCH_SUMMARY"; fi
}

tell() {
  note "NOTE ${ORCH_NAME:-job}: $*"
}

step() {
  local label=$1 out rc ex
  shift
  out=$(mktemp)
  printf '\n== %s: %s\n' "$label" "$*"
  # Keep running subsequent steps even when the job uses errexit or pipefail.
  rc=0
  (set -o pipefail; "$@" 2>&1 | tee "$out") || rc=$?
  ORCH_STEPS=$((ORCH_STEPS + 1))
  if ((rc == 0)); then
    note "- $label: PASS"
  else
    ORCH_FAILED=$((ORCH_FAILED + 1))
    note "- $label: FAIL (exit $rc)"
    # Up to eight lines that name a location; failing that, the last eight.
    ex=$(grep -E '[^[:space:]]+\.[A-Za-z0-9]+[:(][0-9]+' "$out" | grep -v node_modules | sort -u | sed -n '1,8p' || true)
    if [[ -z $ex ]]; then ex=$(tail -n 8 "$out"); fi
    if [[ -n ${ORCH_SUMMARY:-} && -n $ex ]]; then
      printf '%s\n' "$ex" | cut -c1-200 | sed 's/^/    /' >>"$ORCH_SUMMARY"
    fi
  fi
  rm -f "$out"
  return 0
}

finish() {
  printf '\n%s of %s steps failed\n' "$ORCH_FAILED" "$ORCH_STEPS"
  ((ORCH_FAILED == 0)) || exit 1
  exit 0
}

unconfigured() { note "Configure ${BASH_SOURCE[1]}"; exit 3; }
