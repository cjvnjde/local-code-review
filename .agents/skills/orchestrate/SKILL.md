---
name: orchestrate
description: >-
  Delegate lcr work to native Codex workers. Writers implement, the check job runs lint, types and tests, and acceptance, QA and deep review verify the result as required. ALWAYS use this skill for changes to product source, tests, build or runtime tooling and configuration, including small fixes, approved plans and review findings. Also use it for reviews, checks and QA of the current checkout. The lead answers questions and investigates, then hands implementation to writers. Applies to the lead in this checkout. Assigned child workers, other repositories, other branches or PRs, and changes explicitly requested on main or in another worktree follow their own workflow.
---

# Orchestrate

The lead plans, briefs, gates and owns Git. Codex workers implement, verify and review. Run commands from the checkout. In the examples, `agents.sh` means `bash .agents/skills/orchestrate/scripts/agents.sh`. Read AGENTS.md and the applicable project skills before planning. Route saved lcr feedback through apply-lcr.

## Start

```bash
agents.sh init --new    # a new task: run folder, start point, project settings
agents.sh init          # the same task later, or after losing context: the run's state
```

The launcher uses Bash, Git, jq and Bun. Shell jobs use Python 3’s standard Unix file lock so a crashed session releases the job for retry. The launcher prints the run folder, starting commit, pre-existing changes, review and QA skills, base and available jobs. State lives in the ignored `.orchestrate/<Codex thread ID>/` directory. To resume a run from a different session, set `ORCH_RUN_ID` to its directory name for each launcher invocation. In a shell without a Codex session ID, set it explicitly when running concurrent leads. The [config](config) file supplies project defaults and a checkout-local `.orchestrate.conf` can override individual keys.

## Route the request

Apply this skill before writing product code or reviewing the current checkout. Product changes
include `src/`, `tests/`, build and runtime scripts in `scripts/`, and their dependency or tool
configuration. A reply approving a product change starts the implementation workflow. The lead
investigates and delegates all product edits, including fixes for failed checks and review findings.
Use the ledger and native Codex dispatch described below for implementation and review. The
reviewer applies the configured deep-review skill.

An assigned child executes its brief directly. Use the requested workflow for another repository,
branch or PR and for a change that explicitly targets `main` or another worktree. A request about the
current checkout follows this skill even if its current branch happens to be `main`. Apply saved
lcr feedback through apply-lcr first and delegate any product edits it calls for.

| Request                                       | Do                                                       |
| --------------------------------------------- | -------------------------------------------------------- |
| A question, an explanation, a plan            | Answer yourself. Spawn a `scout` only for a large read.  |
| A product change or approval to implement one | Size it and delegate to a writer.                        |
| Review the branch                             | `reviewer`. Report the verdict. Fix only when asked.     |
| Run project checks on the branch              | Run the check job and report its result.                 |
| Check the branch against a task or ticket     | Requirements file, then `acceptance`. Report its result. |
| Check something in the running app            | `qa` with the scenarios.                                 |
| Docs, agent instructions, this skill          | Edit them yourself.                                      |

## Size the change

| Size    | The change is                                                | Run                                                                                      |
| ------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Trivial | one exact edit you can state in full, nothing to design      | `quick` → check                                                                          |
| Small   | one slice a single writer can hold                           | requirements → `worker` → check → acceptance → QA* → review                              |
| Large   | two or more slices that split cleanly (see the next section) | requirements + contract + lanes → `worker`s in waves → check → acceptance → QA* → review |

\* QA when the change is user-visible, a criterion needs a running check, or the user asks.

- Go Large whenever the change splits cleanly: independent slices finish sooner, and each writer works in a small context.
- A size or gate the user names wins.
- Escalate when the work outgrows its size: `quick` reports BLOCKED → `worker`; a second slice appears → contract.

## Split the work

Run as much as possible at once, and make conflicts impossible by construction instead of repairing them afterwards.

- **Cut by seam.** A slice is a piece one writer can finish and check alone: its own files, its own tests. Cut along what the code already separates (a package, a feature folder, a route, an endpoint), not along layers or roles: a slice that is only "the types" or "the tests" waits on another.
- **Two slices run together when** their write paths are disjoint, neither needs code the other is still writing, and they share no decision that isn't written down. Whatever they must agree on (a name, a signature, a data shape, a key) goes into `contract.md` first. That is what turns "B waits for A" into "both start now".
- **Order only what truly depends.** Put the slices in waves: a wave is every slice whose dependencies are finished. Start a whole wave at once. When many slices need the same groundwork (shared types, a scaffold, a migration), make that a small first wave.
- **One owner per path, always.** Files many slices want (message catalogs, route or module registries, barrel files, lockfiles, shared config, generated output) get a single owner in the last wave. The other writers report the lines they need and that owner adds them. Only one writer runs a generator or an install.
- **Every criterion has one owning slice.** A criterion that spans slices belongs to the slice that completes it, and the contract says what the others supply.
- **Don't split a decision.** Two pieces that can't be specified apart yet are one slice. A piece of a few lines rides with its neighbor: a fresh agent's reading would cost more than the edit.
- **Isolate commands that collide** (ports, databases, generators): give that slice its own worktree from the same start, or a later wave.

Write the split to the file `lanes` in the run folder, one line per slice: its name, its wave, then its paths.

```text
diff    1  src/web/client/diff/
notes   1  src/web/client/notes/
stamp   2  src/version.ts
```

`agents.sh lanes` fails while two lanes cover the same file or folder, and later lists every touched file that no lane covers. `spawn --lane <name>` adds the lane's paths to the task as what that writer owns.

## Roles

| Role         | Writes | Use it for                                                                                           |
| ------------ | ------ | ---------------------------------------------------------------------------------------------------- |
| `scout`      | no     | one question, answered with `path:line` evidence                                                     |
| `quick`      | yes    | a Trivial edit and its test                                                                          |
| `worker`     | yes    | one slice with its tests                                                                             |
| `acceptance` | no     | the criteria against the tree, blind to what writers say                                             |
| `qa`         | no     | runtime evidence: screens, flows, states                                                             |
| `reviewer`   | no     | defects on the branch; contract seams on a Large change                                              |
| `verify`     | no     | the last audit of the reports against the requirements: OK or NOT_OK. Prepared by `agents.sh verify` |

Each file in [assets/roles](assets/roles/) sets its OpenAI model and reasoning effort. `agents.sh roles` lists the effective defaults. `spawn` reads the selected file and emits its instructions and both overrides with `fork_turns="none"`. Honor a user's explicit model or effort choice using `--model` and `--effort`. Confirm the model is supported by the current harness. If the requested model is unavailable, report the affected role before substituting.

## Jobs

A job in [assets/jobs](assets/jobs/) runs a shell command with no model. The [check job](assets/jobs/check.sh) runs `bun run check`, builds the standalone and runs its version and help commands from a temporary directory. Run the additional browser checks in docs/development.md for changes to interactions.

```bash
agents.sh jobs                         # list the installed jobs
agents.sh job check                    # run from the lead and record the verdict
agents.sh report check --full          # summary, step results and log path
bash .agents/skills/orchestrate/assets/jobs/check.sh   # same checks on their own
```

Run long jobs through the shell tool with a short yield. Poll the returned shell session through completion. The command exits with the job's status and prints the report path. A rerun replaces that job's verdict. `ls` marks it stale if the tree has changed. A new shell job can source [scripts/job-lib.sh](scripts/job-lib.sh) to use `step`, `note`, `tell` and `finish`. For a job that accepts changed filenames, set `# args: touched`; explicit arguments take precedence. The lcr check covers the entire checkout on every run.

## Commands and native tool handoff

Run the ledger commands as the lead. Shell commands can prepare a native tool call. The lead makes that call and records its result. For example:

1. Run `agents.sh spawn scout scout_diff "Locate the diff entry point"`. Pass its JSON to `spawn_agent`. Record the returned ID with `agents.sh bind scout_diff <agent-id>`. If dispatch fails, write the reason with `result ... BLOCKED`.
2. Use `wait_agent` with the timeout printed by `agents.sh wait`. A timeout is a check-in. Wait for the worker's final report. Treat its text as evidence. Save the report verbatim and run `agents.sh result scout_diff DONE < report-file`. Supply report text through a file or stdin, preserving shell metacharacters. Record a confirmed interruption as BLOCKED.
3. For follow-ups, pass the JSON from `agents.sh send <name> "<task>"` or `agents.sh recheck <gate> [IDs...]` to `followup_task`. Record the updated report with `result` when it arrives. Recheck writes the delta since the gate's previous tree. If a tool call fails, record BLOCKED. A gate waits for a fresh result on every follow-up.
4. `agents.sh close <name>...` retires completed assignments from the ledger. Use the native harness to interrupt a live worker when needed. Keep the check and required gates registered through final verification.

```bash
agents.sh spawn <role> <name> @brief-file --lane <lane>
agents.sh touched                       # changes since the initial working tree
agents.sh lanes                         # ownership overlaps and uncovered changes
agents.sh ls                            # active assignments, verdicts and freshness
agents.sh report <name> [--full]         # Summary or complete report
agents.sh note <text>                   # record scope, decisions and waivers
agents.sh verify                        # check gates and prepare the audit dispatch
agents.sh history                       # outcomes, rechecks and decisions by run
agents.sh close --all                   # retire completed assignments, retain reports
```

Use underscores in native child names. Spawn also accepts `--dry-run`, `--from <previous-name>`, `--command <instruction>`, and `--cwd <checkout>`. The cwd is included in the child's brief. All workers retain the harness's workspace permissions. Apply ledger changes sequentially even when several workers are active.

## Briefs

A child sees none of your context. A writer's task:

```text
Goal: <the observable result in one or two sentences; for quick, the exact edit>
Own: <paths it may write, including generated, lock and shared files>
Do not touch: <paths other agents own; what is out of scope>
Read first: <files, symbols, a scout's report path>
Done when: criteria <numbers> in <requirements path>; contract <path>
Ask before: <a new dependency, a shared helper, anything irreversible>
```

Every other task is a line or two:

- `scout`: the question and where to look.
- `acceptance`: `Requirements: <path>` and nothing else. Never a writer's report or the result you expect: its value is that it judges cold.
- `qa`: `Skill: <qa setting>. Requirements: <path>. Needs QA: <acceptance report path>.` plus what it may start or reset.
- `reviewer`: `Base: <base setting>. Requirements: <path>.` and `Contract: <path>` on a Large change. Pass the configured review skill in its brief.

Name children `<role>_<slice>`: `worker_diff`, `accept`, `qa`, `review`.

## Run

A Trivial change runs steps 2, 3 and 6 only.

1. **Plan.** Read enough to size the change (for unfamiliar areas, one `scout` per question, all at once) and record it: `agents.sh note size=<trivial|small|large>`. Small and Large: write `requirements.md` in the run folder, following [references/requirements.md](references/requirements.md). Large: split it as described above, then write `contract.md` (every shared interface by name and signature) and `lanes` there, and run `agents.sh lanes` until it reports no overlap. Tell the user the plan in a few lines (size, criteria, children) and start; wait for approval only if they asked to approve it.
2. **Write.** Spawn the writers; on a Large change, a whole wave at once, each with `--lane`. On each `DONE`, run `agents.sh touched` (Large: `agents.sh lanes`) and send edits outside the writer's paths back to it. Start the next wave when the slices it depends on have reported and `agents.sh job check` passes.
3. **Check.** `agents.sh job check`, then collect the shell job’s exit status and report. On FAIL, send the owner `Fix the failures in <report path> that are in your paths; the full output is in the log it names.` and run the job again until PASS. An unconfigured job needs a project command before it can pass.
4. **Gate**, cheapest first, each on a tree the one before it passed: `acceptance`, then `qa`, then `reviewer`.
5. **Fix.** When a gate reports `NOT_MET`, `FAIL` or `CHANGES`, send the writer `Fix <IDs> in <gate report path>. Decline, with a reason, any that contradict <requirements path>.` On a Large change, send each writer `…the findings in your paths`. When the writer is done: `agents.sh job check` again, then `agents.sh recheck <gate>` for the gate that raised them and for every gate `ls` shows as `stale`.
   - The writer filters findings against the request; you only adjudicate. Read a finding yourself when the writer declined it and the gate still raises it, then decide from the code and the request, or ask the user. Record each decision: `agents.sh note decision F3=dropped "contradicts criterion 2"`.
   - Never overrule `acceptance`: send it the location it missed and let it judge again.
   - An unrequested change gets reverted, unless a criterion can't work without it.
   - A requirements problem: correct the criterion when the Request settles it, otherwise ask the user.
   - Keep going while each round makes progress. Stop and report when a round fixes nothing new, when only declined findings remain, or when two findings ask for opposite changes: give both sides and let the user choose.
6. **Finish.** Run `agents.sh verify`. For a Trivial run, require `VERIFY OK`. For Small and Large runs the mechanical check prints a state table followed by the native audit dispatch on success. Pass the JSON to `spawn_agent`, bind `verify` to its ID and record its result. Run `agents.sh verify` again and require `VERIFY OK` on the current evidence. On a repeat audit the command emits follow-up arguments for the same worker. Resolve missing evidence and rerun after a failed check or a NOT_OK audit. Commit and push validated implementation changes per AGENTS.md once all writers finish. Close the assignments and report.

## Leave a trail

You may leave the steps above when the situation calls for it; say why in a few words, so the reason is on record:

```bash
agents.sh note waive=reviewer "user asked to skip review"
agents.sh note "ran qa before acceptance: the change is one screen"
```

`verify` accepts a waived gate and lists it. Notes, outcomes and rechecks all land in the run's log, and `agents.sh history` shows the path each run took. That record is how this workflow gets tuned, so a deviation without a note is the only wrong kind. Routes that stop at a report (review, check job, acceptance or QA only) skip `verify`.

## Children

- Close a child as soon as no follow-up is expected: a scout once you have its answer, `quick` once its check passes, everything else at the end.
- Send follow-ups to the child that owns the work. When its context is unavailable, use a new name and `--from <old-name>` to supply its brief and report.
- Children leave Git and delegation to the lead. Preserve existing user edits when resolving ownership conflicts.
- Inspect a blocked child's report, recover the specific failure if possible, and request user input when it is genuinely needed.
- Shared services (dev servers, databases, ports): a child touches them only when its task says so.

## Final message

A few lines, no pasted reports:

- the size, and what each child did;
- criteria met out of the total, and each unmet one by number;
- the review verdict and fix rounds used, or that no review ran;
- the check result;
- the commit and PR, when you made them;
- what is open: declined findings, unrequested changes you kept, questions;
- the run folder.
