#!/usr/bin/env bash
# The lead owns this ledger. Codex runs model calls, the shell runs fixed jobs.
set -euo pipefail
SKILL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ROLES="$SKILL/assets/roles"
NAME_RE='^[a-z0-9][a-z0-9_-]{0,31}$'
die() { printf 'agents.sh: %s\n' "$*" >&2; exit 1; }
warn() { printf 'agents.sh: %s\n' "$*" >&2; }
name_ok() { [[ ${1:-} =~ $NAME_RE ]] || die "invalid name: ${1:-}"; }
usage() {
  cat <<'EOF'
agents.sh init [--new] | roles | jobs | ls | touched | lanes | history
agents.sh spawn ROLE NAME TASK|@FILE [--lane L] [--from NAME] [--dry-run]
               [--model M] [--effort E] [--cwd DIR] [--command INSTRUCTION]
agents.sh bind NAME AGENT_ID
agents.sh result NAME OUTCOME < report.md
agents.sh send NAME MESSAGE | wait | recheck NAME [finding IDs...]
agents.sh report NAME [--full] | close NAME... | close --all
agents.sh job JOB [--name NAME] [--] [args...]
agents.sh note TEXT... | verify [--no-agent]
spawn, send, wait and recheck emit arguments for native Codex tools.
EOF
}
ctx() {
  LEAD=${ORCH_RUN_ID:-${CODEX_THREAD_ID:-${CODEX_SESSION_ID:-local}}}
  [[ $LEAD =~ ^[A-Za-z0-9_-]+$ ]] || die "invalid run ID"
  ROOT=$(git rev-parse --show-toplevel) || die 'run from the project checkout'
  ROOT=$(cd "$ROOT" && pwd -P)
  RUN="$ROOT/.orchestrate/$LEAD"
}
# Snapshot objects live with the run. Read existing Git objects from the checkout.
snapshot_env() {
  [[ ${GIT_OBJECT_DIRECTORY:-} != "$RUN/objects" ]] || return 0
  local objects
  objects=$(git -C "$ROOT" rev-parse --path-format=absolute --git-path objects)
  export GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects${GIT_ALTERNATE_OBJECT_DIRECTORIES:+:$GIT_ALTERNATE_OBJECT_DIRECTORIES}"
  export GIT_OBJECT_DIRECTORY="$RUN/objects"
}
need_run() {
  ctx
  [[ -s $RUN/start ]] || die 'initialize this run with agents.sh init'
  snapshot_env
  sync_outcomes
}
# fm <file> <key>: a `key: value` line from the frontmatter.
fm() {
  awk -v k="$2" '
    NR == 1 && $0 == "---" { f = 1; next }
    f && $0 == "---" { exit }
    f { i = index($0, ":"); if (i && substr($0, 1, i - 1) == k) { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v); print v; exit } }
  ' "$1"
}
# conf <key> [default]: the checkout's .orchestrate.conf wins over the skill's config.
conf() {
  local f v
  for f in "$ROOT/.orchestrate.conf" "$SKILL/config"; do
    if [[ -f $f ]] && v=$(awk -v k="$1" '{ i = index($0, "="); if (i && substr($0, 1, i - 1) == k) { print substr($0, i + 1); f = 1; exit } } END { exit !f }' "$f"); then
      if [[ -n $v ]]; then printf '%s' "$v"; else printf '%s' "${2:-}"; fi
      return 0
    fi
  done
  printf '%s' "${2:-}"
}
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0; }
startval() { awk -F= -v k="$1" '$1 == k { print $2; exit }' "$RUN/start"; }
iso() { date -d "@$1" +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -r "$1" +%Y-%m-%dT%H:%M:%S; }
log() { printf '%s %s\n' "$(date +%Y-%m-%dT%H:%M:%S)" "$*" >>"$RUN/log"; }
addr_of() { awk -F'\t' -v n="$1" '$1 == n { print $4; exit }' "$RUN/children.tsv"; }
role_of() { awk -F'\t' -v n="$1" '$1 == n { print $2; exit }' "$RUN/children.tsv"; }
unregister() {
  awk -F'\t' -v n="$1" '$1 != n' "$RUN/children.tsv" >"$RUN/children.tmp" || true
  mv "$RUN/children.tmp" "$RUN/children.tsv"
}

# note_val <key>: the last key= value in the lead's notes. note_vals: all of them.
note_val() {
  awk -v k="$1" '$2 == "note" { for (i = 3; i <= NF; i++) if (index($i, k "=") == 1) v = substr($i, length(k) + 2) } END { print v }' "$RUN/log" 2>/dev/null
}
note_vals() {
  awk -v k="$1" '$2 == "note" { for (i = 3; i <= NF; i++) if (index($i, k "=") == 1) printf "%s ", substr($i, length(k) + 2) }' "$RUN/log" 2>/dev/null
}

# result_of <name>: the one word a child or job wrote as its outcome, or "-".
result_of() {
  if [[ -s $RUN/$1.outcome ]]; then
    head -n 1 "$RUN/$1.outcome" | tr -d '[:space:]'
  else
    printf '%s' '-'
  fi
}

# Copy each new outcome word into the log, stamped with the time it was written,
# so the log is the record of the path a run took.
sync_outcomes() {
  local name role rest f key
  [[ -s $RUN/children.tsv ]] || return 0
  while IFS=$'\t' read -r name role rest; do
    f="$RUN/$name.outcome"
    if [[ -n $name && -s $f ]]; then
      key="$(mtime "$f") $(result_of "$name")"
      if [[ ! -f $f.seen || $(cat "$f.seen") != "$key" ]]; then
        printf '%s outcome name=%s role=%s value=%s\n' "$(iso "${key%% *}")" "$name" "$role" "${key#* }" >>"$RUN/log"
        printf '%s' "$key" >"$f.seen"
      fi
    fi
  done <"$RUN/children.tsv"
  return 0
}

# The split of a Large change is the file $RUN/lanes, one line per lane:
#   <lane> <wave> <path> [<path>...]     git pathspecs without spaces; # starts a comment
# with_lane <lane> <task>: the task with the lane's paths added as what it owns.
with_lane() {
  local paths
  [[ -s $RUN/lanes ]] || die "no lanes file: $RUN/lanes"
  paths=$(awk -v l="$1" '$1 == l { for (i = 3; i <= NF; i++) printf "%s ", $i }' "$RUN/lanes")
  [[ -n $paths ]] || die "no lane '$1' in $RUN/lanes"
  printf '%s\n\nOwn (lane %s): %s\nDo not touch: the paths of the other lanes, listed in %s.\n' "$2" "$1" "${paths% }" "$RUN/lanes"
}

# lanes_report: the lanes with what each has touched, then the problems: lanes
# that cover the same file or folder, and touched files no lane covers.
# Returns 1 when it found a problem.
lanes_report() {
  local f="$RUN/lanes" tmp start cur lane wave rest n i j p q hit bad=0
  local -a names=() specs=()
  if [[ ! -s $f ]]; then
    echo "no lanes file: $f"
    return 0
  fi
  tmp=$(mktemp -d)
  start=$(startval tree)
  cur=$(tree_hash)
  git -C "$ROOT" diff --name-only --no-renames "$start" "$cur" | sort -u >"$tmp/touched"
  : >"$tmp/owned"
  printf '%-16s %-5s %-8s %s\n' LANE WAVE TOUCHED PATHS
  while read -r lane wave rest; do
    if [[ -z $lane || $lane == \#* ]]; then continue; fi
    if [[ ! $lane =~ $NAME_RE || ! $wave =~ ^[1-9][0-9]*$ || -z $rest ]]; then
      printf 'bad line: %s %s %s\n' "$lane" "$wave" "$rest"
      bad=1
      continue
    fi
    if [[ -f $tmp/specs.$lane ]]; then printf 'duplicate lane: %s\n' "$lane"; bad=1; continue; fi
    read -r -a specs <<<"$rest"
    printf '%s\n' "${specs[@]}" >"$tmp/specs.$lane"
    git -C "$ROOT" diff --name-only --no-renames "$start" "$cur" -- "${specs[@]}" | sort -u >"$tmp/touched.$lane"
    cat "$tmp/touched.$lane" >>"$tmp/owned"
    { git -C "$ROOT" ls-files -co --exclude-standard -- "${specs[@]}" 2>/dev/null; cat "$tmp/touched.$lane"; } | sort -u >"$tmp/files.$lane"
    n=$(grep -c . "$tmp/touched.$lane" || true)
    printf '%-16s %-5s %-8s %s\n' "$lane" "$wave" "$n" "$rest"
    names+=("$lane")
  done <"$f"
  for ((i = 0; i < ${#names[@]}; i++)); do
    for ((j = i + 1; j < ${#names[@]}; j++)); do
      hit=$(comm -12 "$tmp/files.${names[i]}" "$tmp/files.${names[j]}" | sed -n '1p')
      if [[ -z $hit ]]; then
        # Paths that don't exist yet: one lane's path inside another's.
        while read -r p; do
          while read -r q; do
            p=${p%/} q=${q%/}
            if [[ $p == "$q" || $p == "$q"/* || $q == "$p"/* ]]; then hit=$p; fi
          done <"$tmp/specs.${names[j]}"
        done <"$tmp/specs.${names[i]}"
      fi
      if [[ -n $hit ]]; then
        printf 'overlap: %s and %s both cover %s\n' "${names[i]}" "${names[j]}" "$hit"
        bad=1
      fi
    done
  done
  sort -u "$tmp/owned" >"$tmp/owned.sorted"
  if [[ -n $(comm -23 "$tmp/touched" "$tmp/owned.sorted" | head -n 1) ]]; then
    echo 'touched outside every lane:'
    comm -23 "$tmp/touched" "$tmp/owned.sorted" | sed 's/^/  /'
    bad=1
  fi
  rm -rf "$tmp"
  return "$bad"
}

# job_file <job>: the script in assets/jobs, with or without an extension.
# jhdr <file> <key>: a "# key: value" line from the top of a job script.
job_file() {
  local f
  for f in "$SKILL/assets/jobs/$1" "$SKILL/assets/jobs/$1".*; do
    if [[ -f $f ]]; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}
jhdr() { sed -n '1,12p' "$1" | sed -n "s/^# $2:[[:space:]]*//p" | head -n 1; }

# One hash for the checkout's content: tracked and untracked files, not ignored
# ones. Leaves the index and the working tree alone; writes loose objects.
tree_hash() {
  local scratch tree idx
  scratch=$(mktemp -d)
  idx=$(git -C "$ROOT" rev-parse --path-format=absolute --git-path index)
  cp "$idx" "$scratch/index" 2>/dev/null || true
  if GIT_INDEX_FILE="$scratch/index" git -C "$ROOT" add -A >/dev/null 2>&1 &&
    tree=$(GIT_INDEX_FILE="$scratch/index" git -C "$ROOT" write-tree 2>/dev/null); then
    rm -rf "$scratch"
    printf '%s' "$tree"
  else
    rm -rf "$scratch"
    die "could not hash the content of $ROOT"
  fi
}


status_of() {
  if [[ -s $RUN/$1.outcome ]]; then printf 'finished'
  elif [[ $(role_of "$1") == job ]]; then printf 'running'
  else printf 'working'; fi
}
list() {
  local cur name role runner addr tree
  cur=$(tree_hash)
  printf '%-18s %-12s %-10s %-12s %-8s %s\n' NAME ROLE STATUS RESULT TREE ADDRESS
  while IFS=$'\t' read -r name role runner addr; do
    tree=-
    if [[ -f $RUN/$name.mark ]]; then
      if [[ $(cat "$RUN/$name.mark") == "$cur" ]]; then tree=current; else tree=stale; fi
    fi
    printf '%-18s %-12s %-10s %-12s %-8s %s\n' "$name" "$role" "$(status_of "$name")" "$(result_of "$name")" "$tree" "$addr"
  done <"$RUN/children.tsv"
}
show() {
  local n f
  n=$(grep -c . "$RUN/dirty" 2>/dev/null || true)
  printf 'run: %s\n' "$RUN"
  printf 'lead: %s (%s) | branch: %s | start: %s\n' "$LEAD" codex "$(git -C "$ROOT" branch --show-current)" "$(startval commit | cut -c1-10)"
  printf 'paths already changed at the start: %s (%s)\n' "${n:-0}" "$RUN/dirty"
  printf 'settings: review=%s | qa=%s | base=%s\n' "$(conf review -)" "$(conf qa -)" "$(conf base -)"
  printf 'size: %s\n' "$(n=$(note_val size) && printf '%s' "${n:-not recorded yet (agents.sh note size=...)}")"
  printf 'jobs:'
  for f in "$SKILL"/assets/jobs/*; do
    if [[ -f $f ]]; then f=$(basename "$f") && printf ' %s' "${f%.*}"; fi
  done
  printf '\n'
  for f in requirements.md contract.md; do
    if [[ -f $RUN/$f ]]; then printf '%s: %s\n' "${f%.md}" "$RUN/$f"; fi
  done
  list
  if [[ -s $RUN/log ]]; then
    echo 'log:'
    tail -n 12 "$RUN/log" | sed 's/^/  /'
  fi
}

cmd_init() {
  ctx
  if [[ ${1:-} == --new && -d $RUN ]]; then
    if [[ -s $RUN/children.tsv ]]; then die "this run still has children; close them first (agents.sh close --all)"; fi
    mv "$RUN" "$RUN.$(date +%Y%m%d-%H%M%S).$$"
  fi
  if [[ ! -f $RUN/start ]]; then
    git -C "$ROOT" rev-parse --verify HEAD >/dev/null 2>&1 || die "the checkout has no commit yet"
    mkdir -p "$RUN"
    printf '*\n' >"$ROOT/.orchestrate/.gitignore"
    mkdir -p "$RUN/objects"
    snapshot_env
    local start_tree
    start_tree=$(tree_hash)
    {
      printf 'commit=%s\n' "$(git -C "$ROOT" rev-parse HEAD)"
      printf 'tree=%s\n' "$start_tree"
    } >"$RUN/start"
    git -C "$ROOT" status --short >"$RUN/dirty"
    : >"$RUN/children.tsv"
    log "init commit=$(startval commit | cut -c1-10)"
  else
    snapshot_env
    sync_outcomes
  fi
  show
}


cmd_roles() {
  local f
  printf '%-12s %-18s %-8s %-6s %s\n' ROLE MODEL EFFORT WRITE DESCRIPTION
  for f in "$ROLES"/*.md; do
    printf '%-12s %-18s %-8s %-6s %s\n' "$(basename "$f" .md)" "$(fm "$f" model)" "$(fm "$f" reasoning_effort)" "$(fm "$f" write)" "$(fm "$f" description)"
  done
}

cmd_spawn() {
  local role=${1:?missing role} name=${2:?missing name}
  shift 2
  name_ok "$role"; name_ok "$name"
  [[ $name =~ ^[a-z0-9_]+$ ]] || die 'native task names allow lowercase letters, digits and underscores'
  [[ $name != requirements && $name != contract && $name != check ]] || die "reserved name $name"
  if [[ $name == verify || $role == verify ]]; then
    [[ $name == verify && $role == verify ]] || die 'reserve verify for the final audit'
  fi
  [[ -f $ROLES/$role.md ]] || die "unknown role $role"
  need_run
  local task='' from='' lane='' model='' effort='' command='' dry=0 cwd="$ROOT" args
  while (($#)); do
    case $1 in
      --from) from=${2:?}; shift 2 ;;
      --lane) lane=${2:?}; shift 2 ;;
      --model) model=${2:?}; shift 2 ;;
      --effort) effort=${2:?}; shift 2 ;;
      --command) command=${2:?}; shift 2 ;;
      --cwd) cwd=${2:?}; shift 2 ;;
      --dry-run) dry=1; shift ;;
      -*) die "unknown option $1" ;;
      *) [[ -z $task ]] || die 'quote the assignment'; task=$1; shift ;;
    esac
  done
  if [[ $task == @* ]]; then task=$(cat -- "${task#@}"); fi
  [[ -n $task || -n $command ]] || die 'missing assignment'
  cwd=$(cd "$cwd" && pwd -P)
  if [[ -n $from ]]; then
    name_ok "$from"
    [[ -f $RUN/$from.brief.md && $from != "$name" ]] || die 'missing previous brief or reused name'
    task="Continue from $RUN/$from.brief.md and its report at $RUN/$from.md. $task"
  fi
  if [[ -n $lane ]]; then task=$(with_lane "$lane" "$task"); fi
  if [[ -n $command ]]; then task="$command"$'\n'"$task"; fi
  task="Checkout: $cwd. Follow its AGENTS.md and applicable skills. The lead owns Git and starts all workers. Return your report with a one-word outcome ($(fm "$ROLES/$role.md" outcomes) or BLOCKED), a Summary and stable finding IDs. The lead saves it in $RUN/$name.md.
$task"
  # Native tool names live for the lead's whole thread, across ledger runs.
  local native_name="${name}_$(date +%s)_$$"
  args=$(printf '%s\n' "$task" | bun "$SKILL/scripts/dispatch.ts" "$role" "$native_name")
  if [[ -n $model ]]; then args=$(jq --arg m "$model" '.model=$m' <<<"$args"); fi
  if [[ -n $effort ]]; then args=$(jq --arg e "$effort" '.reasoning_effort=$e' <<<"$args"); fi
  if ((!dry)); then
    [[ -z $(addr_of "$name") && ! -e $RUN/$name.lock ]] || die "name already in use: $name"
    rm -f "$RUN/$name.md" "$RUN/$name.mark" "$RUN/$name.outcome" "$RUN/$name.outcome.seen"
    if [[ $(fm "$ROLES/$role.md" gate) == yes ]]; then tree_hash >"$RUN/$name.mark"; fi
    printf '%s\n' "$task" >"$RUN/$name.brief.md"
    printf '%s\t%s\tcodex\tpending\n' "$name" "$role" >>"$RUN/children.tsv"
    log "spawn name=$name role=$role model=$(jq -r .model <<<"$args") effort=$(jq -r .reasoning_effort <<<"$args")"
  fi
  printf '%s\n' "$args"
}

cmd_bind() {
  need_run; name_ok "$1"
  [[ $(addr_of "$1") == pending ]] || die 'expected pending dispatch'
  [[ -n $2 && $2 != pending && $2 != *[[:space:]]* ]] || die 'invalid native agent ID'
  awk -F'\t' -v OFS='\t' -v n="$1" -v a="$2" '$1==n {$4=a} {print}' "$RUN/children.tsv" >"$RUN/children.tmp"
  mv "$RUN/children.tmp" "$RUN/children.tsv"
}

cmd_result() {
  need_run; name_ok "$1"
  local role words
  role=$(role_of "$1"); words=' BLOCKED '
  [[ -n $role && $role != job ]] || die 'expected a registered agent'
  [[ ! -s $RUN/$1.outcome ]] || die 'result already collected; send a follow-up for a new turn'
  if [[ $(addr_of "$1") == pending && $2 != BLOCKED ]]; then die 'bind the agent first'; fi
  words+="$(fm "$ROLES/$role.md" outcomes) "
  [[ $words == *" $2 "* && $2 =~ ^[A-Z_]+$ ]] || die "invalid outcome $2 for $role"
  cat >"$RUN/$1.md.tmp"
  [[ -s $RUN/$1.md.tmp ]] || die 'report is empty'
  mv "$RUN/$1.md.tmp" "$RUN/$1.md"
  printf '%s\n' "$2" >"$RUN/$1.outcome"
  sync_outcomes
}

followup() {
  local name=$1 msg=$2 addr
  addr=$(addr_of "$name")
  [[ -n $addr && $addr != pending && $(role_of "$name") != job ]] || die 'expected a bound agent'
  [[ -s $RUN/$name.outcome ]] || die 'collect the previous turn before issuing a follow-up'
  rm -f "$RUN/$name.outcome" "$RUN/$name.outcome.seen"
  jq -n --arg target "$addr" --arg message "$msg" '{target:$target,message:$message}'
}
cmd_send() {
  need_run; name_ok "$1"
  local cur=''
  if [[ -f $RUN/$1.mark ]]; then cur=$(tree_hash); fi
  followup "$1" "${2:?missing message}"
  if [[ -n $cur ]]; then printf '%s\n' "$cur" >"$RUN/$1.mark"; fi
}
cmd_wait() {
  need_run
  local seconds
  seconds=$(conf wait_max 60)
  [[ $seconds =~ ^[1-9][0-9]*$ && $seconds -ge 10 && $seconds -le 3600 ]] || die 'wait_max must be 10 to 3600 seconds'
  jq -n --argjson s "$seconds" '{timeout_ms:($s * 1000)}'
}
cmd_report() {
  local full=0 name='' a f
  for a in "$@"; do
    if [[ $a == --full ]]; then full=1; else name=$a; fi
  done
  [[ -n $name ]] || die 'report needs <name>'
  need_run
  name_ok "$name"
  f="$RUN/$name.md"
  [[ -f $f ]] || die "no report yet: $f"
  printf '%s\n' "$f"
  if ((full)); then
    cat "$f"
  else
    awk '/^## / { n++; if (n == 2) exit } NR > 40 { exit } { print }' "$f"
  fi
}


cmd_recheck() {
  need_run; name_ok "$1"
  local n=$1 cur
  shift
  [[ -f $RUN/$n.mark && $(role_of "$n") != job ]] || die 'expected an agent gate'
  cur=$(tree_hash)
  git -C "$ROOT" diff --name-only --no-renames "$(cat "$RUN/$n.mark")" "$cur" >"$RUN/$n.changed"
  followup "$n" "Recheck ${*:-all criteria} and files listed in $RUN/$n.changed. Return an updated verdict and report."
  printf '%s\n' "$cur" >"$RUN/$n.mark"
  log "recheck name=$n ids=$*"
}
cmd_lanes() {
  need_run
  lanes_report
}

cmd_touched() {
  need_run
  git -C "$ROOT" diff --name-only --no-renames "$(startval tree)" "$(tree_hash)"
}

cmd_jobs() {
  local f n
  printf '%-12s %-8s %s\n' JOB ARGS DESCRIPTION
  for f in "$SKILL"/assets/jobs/*; do
    if [[ -f $f ]]; then
      n=$(basename "$f")
      printf '%-12s %-8s %s\n' "${n%.*}" "$(jhdr "$f" args)" "$(jhdr "$f" description)"
    fi
  done
}


cmd_job() {
  local action=$1
  shift
  local job=${1:?missing job} name jf f rc=0 verdict
  shift
  name_ok "$job"; name=$job
  if [[ ${1:-} == --name ]]; then name=${2:?}; shift 2; fi
  if [[ ${1:-} == -- ]]; then shift; fi
  name_ok "$name"
  [[ $name != requirements && $name != contract && $name != verify && ( $name != check || $job == check ) ]] || die "reserved name $name"
  need_run
  jf=$(job_file "$job") || die "unknown job $job"
  local skip=0
  if [[ -n $(role_of "$name") && $(role_of "$name") != job ]]; then die 'name belongs to an agent'; fi
  [[ ! -f $RUN/$name.brief.md ]] || die "name belongs to a previous agent: $name"
  if [[ $action == job ]]; then
    exec python3 "$SKILL/scripts/job-lock.py" "$RUN/$name.lock" bash "$SKILL/scripts/agents.sh" _job "$job" --name "$name" -- "$@"
  fi
  if [[ -z $(role_of "$name") ]]; then printf '%s\tjob\tsh\tlocal\n' "$name" >>"$RUN/children.tsv"; fi
  rm -f "$RUN/$name.outcome" "$RUN/$name.outcome.seen" "$RUN/$name.md"
  tree_hash >"$RUN/$name.mark"
  if (($# == 0)) && [[ $(jhdr "$jf" args) == touched ]]; then
    while IFS= read -r -d '' f; do
      if [[ -e $ROOT/$f ]]; then set -- "$@" "$f"; fi
    done < <(git -C "$ROOT" diff --name-only -z --no-renames "$(startval tree)" "$(cat "$RUN/$name.mark")")
    if (($# == 0)); then skip=1; fi
  fi
  export ORCH_RUN="$RUN" ORCH_ROOT="$ROOT" ORCH_NAME="$name" ORCH_SUMMARY="$RUN/$name.summary" ORCH_LOG="$RUN/$name.log"
  export ORCH_LIB="$SKILL/scripts/job-lib.sh"
  : >"$ORCH_SUMMARY"
  log "job name=$name script=$job"
  if ((skip)); then
    printf 'No existing touched files; skipped %s.\n' "$job" | tee "$ORCH_SUMMARY" >"$ORCH_LOG"
  else
    (unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
     cd "$ROOT" && bash "$jf" "$@") 9>&- >"$ORCH_LOG" 2>&1 || rc=$?
  fi
  case $rc in 0) verdict=PASS ;; 3) verdict=UNCONFIGURED ;; *) verdict=FAIL ;; esac
  { printf '## Summary\n\n%s (exit %s)\n' "$verdict" "$rc"; cat "$ORCH_SUMMARY"
    printf '\n## Output\n\nFull log: %s\n' "$ORCH_LOG"; } >"$RUN/$name.md"
  printf '%s\n' "$verdict" >"$RUN/$name.outcome"
  sync_outcomes
  printf '%s %s | %s\n' "$verdict" "$name" "$RUN/$name.md"
  exit "$rc"
}
cmd_ls() { need_run; list; }
cmd_close() {
  need_run
  local n
  if [[ ${1:-} == --all ]]; then
    set --
    while IFS=$'\t' read -r n rest; do set -- "$@" "$n"; done <"$RUN/children.tsv"
  fi
  for n in "$@"; do
    name_ok "$n"; [[ -n $(role_of "$n") ]] || die "unknown child $n"
    [[ -s $RUN/$n.outcome ]] || die "$n still active; finish it or record its confirmed interruption"
    unregister "$n"; log "close name=$n"
  done
}
cmd_note() {
  (($#)) || die 'note needs text: size=small, waive=reviewer "why", decision F3=dropped "why"'
  need_run
  local a text
  for a in "$@"; do
    case $a in
      size=trivial | size=small | size=large) ;;
      size=*) die "size is trivial, small or large" ;;
    esac
  done
  text="$*"
  text=${text//$'\n'/ }
  log "note $text"
  printf 'noted: %s\n' "$text"
}

# The finish guard. It leaves the lead free in how it gets there, but a run only
# verifies when the check job and every gate its size requires have passed on the
# tree as it stands now. A small agent then audits the reports themselves.
cmd_verify() {
  local agent=1
  if [[ ${1:-} == --no-agent ]]; then agent=0; fi
  need_run
  local size req='' waived cur name role addr st out tree pass r
  local seen=' ' fails='' rows='' needqa=0 checked=0 state="$RUN/verify.state"
  size=$(note_val size)
  waived=" $(note_vals waive)"
  case $size in
    trivial) ;;
    small | large) req='acceptance reviewer' ;;
    '') fails+="- the size is not recorded: agents.sh note size=<trivial|small|large>"$'\n' ;;
    *) fails+="- unknown size '$size'"$'\n' ;;
  esac
  cur=$(tree_hash)
  if [[ $size == small || $size == large ]]; then
    [[ -s $RUN/requirements.md ]] || fails+="- missing requirements.md"$'\n'
  fi
  if [[ $size == large ]]; then
    [[ -s $RUN/lanes && -s $RUN/contract.md ]] || fails+="- missing lanes or contract.md"$'\n'
  fi
  if [[ -s $RUN/children.tsv ]]; then
    while IFS=$'\t' read -r name role _ addr; do
      if [[ -z $name || $role == verify ]]; then continue; fi
      st=$(status_of "$name")
      out=$(result_of "$name")
      tree='-'
      if [[ -f $RUN/$name.mark ]]; then
        if [[ $(cat "$RUN/$name.mark") == "$cur" ]]; then tree=current; else tree=stale; fi
      fi
      rows+="$(printf '%-18s %-10s %-9s %-12s %s' "$name" "$role" "$st" "$out" "$tree")"$'\n'
      if [[ $st == working || $st == running ]]; then
        fails+="- $name is still $st"$'\n'
      elif [[ $out == BLOCKED ]]; then
        fails+="- $name ($role) is blocked"$'\n'
      elif [[ $role == job ]]; then
        if [[ $name == check ]]; then checked=1; fi
        if [[ $out != PASS ]]; then
          fails+="- job $name: $out"$'\n'
        elif [[ $tree == stale ]]; then
          fails+="- job $name passed on an older tree: run it again"$'\n'
        fi
      elif [[ $tree != - ]]; then
        seen+="$role "
        pass=" $(fm "$ROLES/$role.md" pass) "
        if [[ $pass != *" $out "* ]]; then
          fails+="- $name ($role): $out"$'\n'
        elif [[ $tree == stale ]]; then
          fails+="- $name ($role) judged an older tree: agents.sh recheck $name"$'\n'
        else
          if [[ $out == NEEDS_QA ]]; then needqa=1; fi
        fi
      fi
    done <"$RUN/children.tsv"
  fi
  if [[ -s $RUN/lanes ]] && ! lanes_report >/dev/null; then
    fails+="- the lanes are not clean: agents.sh lanes"$'\n'
  fi
  if ((!checked)); then
    fails+="- the check job has not run: agents.sh job check"$'\n'
  fi
  for r in $req; do
    if [[ $waived != *" $r "* && $seen != *" $r "* ]]; then
      fails+="- no $r gate has run (agents.sh note waive=$r \"<why>\" if the user dropped it)"$'\n'
    fi
  done
  if ((needqa)) && [[ $seen != *" qa "* && $waived != *" qa "* ]]; then
    fails+="- a criterion needs QA, but no qa gate has run"$'\n'
  fi

  {
    printf 'size: %s\nwaived:%s\ntree: %s\n\n' "${size:--}" "${waived% }" "$cur"
    printf '%-18s %-10s %-9s %-12s %s\n' NAME ROLE STATUS RESULT TREE
    printf '%s' "$rows"
    printf '\nlead notes:\n'
    awk '$2 == "note"' "$RUN/log" | cut -d' ' -f3-
    printf '\nmechanical check: %s\n%s' "$(if [[ -n $fails ]]; then echo FAIL; else echo OK; fi)" "$fails"
  } >"$state"

  printf '%-18s %-10s %-9s %-12s %s\n' NAME ROLE STATUS RESULT TREE
  printf '%s' "$rows"
  if [[ -n $fails ]]; then
    log "verify result=FAIL"
    printf 'VERIFY FAIL\n%s' "$fails"
    return 1
  fi
  if [[ $size == trivial ]]; then
    log "verify result=OK"
    printf 'VERIFY OK\n'
    return
  fi
  if ((!agent)); then
    printf 'Mechanical check OK. Final audit required.\n'
    return
  fi
  local evidence signature audit
  evidence=("$state" "$RUN/requirements.md")
  while IFS=$'\t' read -r name role rest; do
    if [[ $role != verify ]]; then evidence+=("$RUN/$name.md"); fi
  done <"$RUN/children.tsv"
  signature=$(git hash-object -- "${evidence[@]}" | git hash-object --stdin)
  if [[ -s $RUN/verify.signature && $(cat "$RUN/verify.signature") == "$signature" && $(result_of verify) == OK ]]; then
    log "verify result=OK"
    printf 'VERIFY OK\n'
    return
  fi
  audit="Requirements: $RUN/requirements.md. State: $state. Reports: $RUN/<name>.md."
  printf 'Mechanical check OK. Dispatch the audit using the following tool arguments.\n'
  if [[ $(addr_of verify) == pending && $(result_of verify) == BLOCKED ]]; then
    unregister verify
  fi
  if [[ -n $(addr_of verify) ]]; then
    [[ -s $RUN/verify.outcome ]] || die 'audit already in progress'
    cmd_send verify "$audit"
  else
    cmd_spawn verify verify "$audit"
  fi
  printf '%s\n' "$signature" >"$RUN/verify.signature"
  log "verify result=AWAITING_AUDIT"
}

# One entry per run in this checkout, read from the logs: the evidence for which
# paths repeat and where the lead had reasons to leave them.
cmd_history() {
  ctx
  local f
  for f in "$ROOT"/.orchestrate/*/log; do
    if [[ -f $f ]]; then
      awk -v run="$(basename "$(dirname "$f")")" '
        NR == 1 { first = $1 }
        { last = $1 }
        $2 == "note" {
          line = $0; sub(/^[^ ]+ note /, "", line)
          if (line ~ /^size=/) { split(line, a, " "); size = substr(a[1], 6) } else notes[++n] = line
        }
        $2 == "outcome" {
          nm = ""; rl = ""; v = ""
          for (i = 3; i <= NF; i++) { split($i, kv, "="); if (kv[1] == "name") nm = kv[2]; if (kv[1] == "role") rl = kv[2]; if (kv[1] == "value") v = kv[2] }
          path = path (path == "" ? "" : " > ") (rl == "job" ? nm : rl) "=" v
        }
        $2 == "recheck" { rounds++ }
        $2 == "verify" { ver = substr($3, 8) }
        END {
          printf "%s  %s to %s  size=%s  rechecks=%d  verify=%s\n", run, first, last, (size == "" ? "?" : size), rounds, (ver == "" ? "not-run" : ver)
          printf "  %s\n", (path == "" ? "(no results yet)" : path)
          for (i = 1; i <= n; i++) printf "  note: %s\n", notes[i]
        }
      ' "$f"
    fi
  done
}

case ${1:-} in
  init) shift; cmd_init "$@" ;;
  roles) cmd_roles ;;
  spawn) shift; cmd_spawn "$@" ;;
  send) shift; cmd_send "$@" ;;
  wait) cmd_wait ;;
  report) shift; cmd_report "$@" ;;
  recheck) shift; cmd_recheck "$@" ;;
  touched) cmd_touched ;;
  lanes) cmd_lanes ;;
  jobs) cmd_jobs ;;
  job | _job) cmd_job "$@" ;;
  bind) shift; cmd_bind "$@" ;;
  result) shift; cmd_result "$@" ;;
  ls) cmd_ls ;;
  close) shift; cmd_close "$@" ;;
  note) shift; cmd_note "$@" ;;
  verify) shift; cmd_verify "$@" ;;
  history) cmd_history ;;
  -h | --help | help) usage ;;
  *) usage >&2; exit 2 ;;
esac
