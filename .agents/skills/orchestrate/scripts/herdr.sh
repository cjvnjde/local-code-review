# Herdr transport for agents.sh. The run ledger holds logical names and the
# immutable addresses returned by hc. Inspect ownership before steering or closing.
require_lead() {
  [[ -z ${ORCH_WORKER_NAME:-} && -n ${HC_TERMINAL_ID:-} &&
     $(startval parent) == "$HC_TERMINAL_ID" ]] ||
    die 'run this from the Herdr App terminal that started the run'
}

terminal_name() {
  local id
  id=$(printf '%s\n' "$RUN" "$(startval parent)" "$1" | git hash-object --stdin)
  printf '%s-%s' "${1:0:22}" "${id:0:9}"
}

have_name() {
  [[ -z $(addr_of "$1") ]] || die "name already in use: $1"
}

owned_terminal() {
  local name=$1 target=$2 info rc
  if info=$(hc get "$target" --json 2>&1); then
    jq -e --arg parent "$(startval parent)" --arg run "$LEAD" --arg name "$name" '
      .parent == $parent and .labels["orchestrate.run"] == $run and .labels["orchestrate.name"] == $name
    ' <<<"$info" >/dev/null || { warn "$target is not a terminal for $name in this run"; return 4; }
    printf '%s\n' "$info"
  else
    rc=$?
    if ((rc != 3)); then warn "$info"; fi
    return "$rc"
  fi
}

bind_terminal() {
  awk -F'\t' -v OFS='\t' -v n="$1" -v a="$2" '$1==n {$4=a} {print}' "$RUN/children.tsv" >"$RUN/children.tmp"
  mv "$RUN/children.tmp" "$RUN/children.tsv"
}

recover_pending() {
  local name role runner address info
  while IFS=$'\t' read -r name role runner address; do
    if [[ $address == pending ]] && info=$(owned_terminal "$name" "$(terminal_name "$name")"); then
      address=$(jq -er '.address' <<<"$info")
      bind_terminal "$name" "$address"
      log "recovered name=$name address=$address"
    fi
  done <"$RUN/children.tsv"
}

name_tab() {
  command -v herdr-app >/dev/null 2>&1 || return 0
  local tab=$1 name=$2 data attempt
  data=$(jq -nc --arg id "$tab" --arg name "$name" '{id:$id,name:$name}')
  for attempt in 1 2 3; do
    if herdr-app do tab.rename "$data" >/dev/null 2>&1; then return 0; fi
    sleep 0.2
  done
  return 0
}

start_terminal() {
  local name=$1 role=$2 runner=$3 cwd=$4 parent info space tab='' output address
  shift 4
  parent=$(startval parent)
  info=$(hc get "$parent" --json)
  space=$(jq -r '.labels["herdr.space"] // empty' <<<"$info")
  local -a launch=(hc run --bg --json --parent "$parent" --name "$(terminal_name "$name")" --cwd "$cwd"
                   --label "orchestrate.run=$LEAD" --label "orchestrate.name=$name")
  if [[ -n $space ]]; then
    tab=$(printf '%s\n' "$RUN" "$name" "$$" "$(date +%s)" | git hash-object --stdin)
    tab="tb${tab:0:32}"
    launch+=(--label "herdr.space=$space" --label "herdr.tab=$tab")
  fi
  if [[ $role == job ]]; then launch+=(--no-notify); fi
  printf '%s\t%s\t%s\tpending\n' "$name" "$role" "$runner" >>"$RUN/children.tsv"
  if ! output=$("${launch[@]}" -- "$@"); then
    recover_pending
    die "Herdr could not confirm startup for $name; run agents.sh init and inspect its status"
  fi
  address=$(jq -er '.address' <<<"$output")
  bind_terminal "$name" "$address"
  log "terminal name=$name address=$address"
  if [[ -n $tab ]]; then name_tab "$tab" "$name"; fi
  jq -n --arg name "$name" --arg role "$role" --arg report "$RUN/$name.md" \
    --arg address "$address" '{name:$name,role:$role,address:$address,report:$report}'
}

terminal_status() {
  local name=$1 address=$2 all=$3
  if [[ -s $RUN/$name.outcome ]]; then
    printf 'finished'
  elif [[ $address == pending ]]; then
    printf 'pending'
  else
    jq -r --arg a "$address" '
      [.terminals[] | select(.address == $a) |
       if .state == "live" then
         ((.status | if type == "object" then .state else . end) // "live")
       else .state end][0] // "gone"
    ' <<<"$all"
  fi
}

remove_terminal() {
  local name=$1 action=$2 address info rc
  address=$(addr_of "$name")
  if [[ $address == pending ]]; then address=$(terminal_name "$name"); fi
  if info=$(owned_terminal "$name" "$address"); then
    address=$(jq -er '.address' <<<"$info")
    if [[ $(jq -r '.state' <<<"$info") == live ]]; then
      [[ $action == close ]] || die "$name is still running ($address)"
      hc kill "$address" >/dev/null
    fi
    hc rm "$address" >/dev/null
  else
    rc=$?
    ((rc == 3)) || die "could not verify ownership of $address"
  fi
}

notify() {
  local name=$1 outcome=$2 summary=$3 parent=$4 report=$5
  summary=${summary//$'\n'/ }
  if ! hc send "$parent" "$outcome $name: $summary | $report" >/dev/null; then
    warn "notification failed; report saved at $report"
  fi
}
