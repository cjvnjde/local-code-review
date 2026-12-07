---
name: orchestrate
description: >-
  Run lcr work in Herdr App using interactive Codex workers and shell jobs. Writers implement, the check job runs lint, types, tests and the standalone build, and acceptance, QA and deep review verify the result as required. ALWAYS use this skill for changes to product source, tests, build or runtime tooling and configuration, including small fixes, approved plans and review findings. Also use it for reviews, checks and QA of the current checkout. The lead answers questions and investigates, then hands implementation to writers. Applies to the lead in this checkout. Assigned child workers, other repositories, other branches or PRs, and changes explicitly requested on main or in another worktree follow their own workflow.
---

# Orchestrate

The lead plans, briefs, verifies results and owns Git. Workers and jobs run in their own Herdr App terminals. Run commands from the checkout in the lead’s Herdr App terminal. In the examples, `agents.sh` means `bash .agents/skills/orchestrate/scripts/agents.sh`. Read AGENTS.md and the applicable project skills before planning. Route saved lcr feedback through apply-lcr.

## Start

```bash
agents.sh init --new    # a new task: run folder, start point, project settings
agents.sh init          # the same task later, or after losing context: the run's state
```

The launcher uses Bash, Git, jq, `hc` (herdr-core), and the Codex CLI. Jobs also need the tools their scripts call. `HC_TERMINAL_ID` identifies the lead. Workers and jobs appear in named tabs in the lead’s Herdr App space. The launcher prints the run folder, starting commit, pre-existing changes, review and QA skills, base and available jobs. State lives in the ignored `.orchestrate/<lead-terminal-id>/` directory. Resume with `agents.sh init` from the same Herdr terminal. Set `ORCH_RUN_ID` for a separate ledger in that terminal. The [config](config) file supplies project defaults, with overrides from a checkout-local `.orchestrate.conf`.

For a delegated change, review, or QA run, start the lead in a Herdr App terminal. If a sandbox denies access to the Herdr socket, request access for the affected command. The [check job](assets/jobs/check.sh) can also run directly for a checks-only request.

## Route the request

Apply this skill before writing product code or reviewing the current checkout. Product changes
include `src/`, `tests/`, build and runtime scripts in `scripts/`, and their dependency or tool
configuration. A reply approving a product change starts the implementation workflow. The lead
investigates and delegates all product edits, including fixes for failed checks and review findings.
Use the Herdr commands below for implementation and review. The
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

Each [role asset](assets/roles/) supplies the worker’s instructions, OpenAI model, reasoning effort and allowed verdicts. `agents.sh roles` lists the defaults. `spawn` combines the role asset and the brief into the first prompt of a fresh, interactive Codex session. Use `--model` or `--effort` for an explicit override. If Codex rejects the model or effort, identify the affected role before choosing a substitute.

## Jobs

A job in [assets/jobs](assets/jobs/) runs a shell command in its own Herdr terminal. The [check job](assets/jobs/check.sh) runs `bun run check`, builds the standalone and runs its version and help commands from a temporary directory. Run the additional browser checks in docs/development.md for changes to interactions.

```bash
agents.sh jobs                         # list the installed jobs
agents.sh job check                    # start the job in Herdr
agents.sh report check --full          # summary, step results and log path
bash .agents/skills/orchestrate/assets/jobs/check.sh   # same checks in the current shell
```

Read the report after the job sends its exit-code-derived verdict. A rerun replaces the verdict. `ls` marks it stale if the tree changes. New job scripts can source [scripts/job-lib.sh](scripts/job-lib.sh) for `step`, `note`, `tell` and `finish`. Set `# args: touched` to pass existing changed files by default. Explicit arguments take precedence. The lcr check covers the entire checkout on every run.

## Herdr commands

```bash
agents.sh spawn scout scout-diff "Locate the diff entry point"
agents.sh spawn worker worker-diff @brief.md --lane diff
agents.sh wait                          # one call, then handle the next report or state change
agents.sh send worker-diff "Fix F1 from the review report"
agents.sh recheck review F1             # send the changed-file list and request a fresh verdict
agents.sh touched                       # changes since the initial working tree
agents.sh lanes                         # ownership overlaps and uncovered changes
agents.sh ls                            # worker addresses, outcomes and tree freshness
agents.sh report review [--full]        # summary or complete report
agents.sh note <text>                   # record scope, decisions and waivers
agents.sh verify                        # check required gates and start the audit if needed
agents.sh history                       # outcomes, rechecks and decisions by run
agents.sh close --all                   # close finished worker and job tabs, retain reports
```

Workers and jobs save a Markdown report, then send a one-line update such as `<hc from="t9 accept">MET accept: 3/3 met | /repo/.orchestrate/t3/accept.md</hc>`. Use the outcome to route the work. Read the saved report for the evidence. Run one `agents.sh wait` per tool call. A timeout is a check-in. If a notification fails, `agents.sh ls` and `agents.sh report <name>` still show saved results.

Use `agents.sh init` to recover a launch interrupted before its address was saved. If a worker has a startup dialog, use `hc read <address> --lines 0` to identify what the user needs to resolve in Herdr. Do not answer permission dialogs for the user or force a message through them. If a worker exits or must be interrupted, record the confirmed blocker with `agents.sh result NAME BLOCKED < report.md`, close it, then respawn when the cause is resolved.

Spawn also accepts `--dry-run`, `--from <previous-name>`, `--command <instruction>`, and `--cwd <checkout>`. Run ledger commands sequentially while workers and jobs run in parallel.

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

Name children by role and slice, such as `worker-diff`, `accept`, `qa` and `review`.

## Run

A Trivial change runs steps 2, 3 and 6 only.

1. **Plan.** Read enough to size the change (for unfamiliar areas, one `scout` per question, all at once) and record it: `agents.sh note size=<trivial|small|large>`. Small and Large: write `requirements.md` in the run folder, following [references/requirements.md](references/requirements.md). Large: split it as described above, then write `contract.md` (every shared interface by name and signature) and `lanes` there, and run `agents.sh lanes` until it reports no overlap. Tell the user the plan in a few lines (size, criteria, children) and start; wait for approval only if they asked to approve it.
2. **Write.** Spawn the writers; on a Large change, a whole wave at once, each with `--lane`. On each `DONE`, run `agents.sh touched` (Large: `agents.sh lanes`) and send edits outside the writer's paths back to it. Start the next wave when the slices it depends on have reported and `agents.sh job check` passes.
3. **Check.** Run `agents.sh job check`, wait for its verdict and read the report. On FAIL, send the owner `Fix the failures in <report path> that are in your paths; the full output is in the log it names.` and run the job again until PASS. An unconfigured job needs a project command before it can pass.
4. **Gate**, cheapest first, each on a tree the one before it passed: `acceptance`, then `qa`, then `reviewer`.
5. **Fix.** When a gate reports `NOT_MET`, `FAIL` or `CHANGES`, send the writer `Fix <IDs> in <gate report path>. Decline, with a reason, any that contradict <requirements path>.` On a Large change, send each writer `…the findings in your paths`. When the writer is done: `agents.sh job check` again, then `agents.sh recheck <gate>` for the gate that raised them and for every gate `ls` shows as `stale`.
   - The writer filters findings against the request; you only adjudicate. Read a finding yourself when the writer declined it and the gate still raises it, then decide from the code and the request, or ask the user. Record each decision: `agents.sh note decision F3=dropped "contradicts criterion 2"`.
   - Never overrule `acceptance`: send it the location it missed and let it judge again.
   - An unrequested change gets reverted, unless a criterion can't work without it.
   - A requirements problem: correct the criterion when the Request settles it, otherwise ask the user.
   - Keep going while each round makes progress. Stop and report when a round fixes nothing new, when only declined findings remain, or when two findings ask for opposite changes: give both sides and let the user choose.
6. **Finish.** Run `agents.sh verify`. For a Trivial run, require `VERIFY OK`. For Small and Large runs, the launcher starts the `verify` worker in Herdr after the mechanical checks pass. Wait for the audit and rerun `agents.sh verify` for `VERIFY OK`. Resolve missing evidence or a `NOT_OK` verdict and rerun. Commit and push validated implementation changes per AGENTS.md once all writers finish. Close the assignments and report.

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
