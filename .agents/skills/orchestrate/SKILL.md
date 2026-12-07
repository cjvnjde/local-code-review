---
name: orchestrate
description: Coordinate a requested lcr implementation, acceptance check, browser QA run, or branch review across native Codex agents. Use when the user asks to orchestrate, delegate, or parallelize work in this repository.
---

# Orchestrate lcr work

The lead owns integration, validation and Git. Use the Codex harness's native subagent tools. In this harness, start a child with `spawn_agent`, track its returned ID, wait for its result with `wait_agent`, and reopen its context with `followup_task` for corrections. Use the equivalent lifecycle tools if the surface exposes different names. A wait timeout means the child may still be running.

## Role assets and models

The role files in [assets/roles](assets/roles/) configure each dispatch. Choose the role for the assignment, then generate its native tool arguments from the role file and your brief. For example, from the repository root:

```sh
bun .agents/skills/orchestrate/scripts/dispatch.ts reviewer review_diff < "$run_dir/review-brief.txt"
```

Here `run_dir` is the run directory you created and `review-brief.txt` contains the scope, base and requirements. Call `spawn_agent` with the resulting JSON. The helper reads the role's model, reasoning effort and instructions, includes the brief, and sets `fork_turns` to `none` so Codex applies both overrides. A full-history fork inherits the lead's settings. A role's write scope is part of its brief. The session's sandbox and approvals still apply.

| Role file                                | When to dispatch                                                      |
| ---------------------------------------- | --------------------------------------------------------------------- |
| [scout](assets/roles/scout.md)           | Answer a bounded question about the checkout with evidence.           |
| [quick](assets/roles/quick.md)           | Make one exact edit and run its focused checks.                       |
| [worker](assets/roles/worker.md)         | Implement one owned slice and verify its criteria.                    |
| [acceptance](assets/roles/acceptance.md) | Compare the integrated tree with the request independently.           |
| [qa](assets/roles/qa.md)                 | Exercise user-visible scenarios with ui-testing.                      |
| [reviewer](assets/roles/reviewer.md)     | Inspect the change with deep-review.                                  |
| [verify](assets/roles/verify.md)         | Audit a multi-step implementation's reports before the lead finishes. |

An explicit user choice takes precedence over a role default. Check the effective model and effort against the current spawn tool. If a setting is unavailable, identify the affected role and get the user's choice before substituting. Record the dispatched pair with the child ID. Keep the same child for rechecks.

## Establish scope

Read the checkout's AGENTS.md, the applicable project skills it lists, and the validation section of docs/development.md. Record the starting commit, branch and pre-existing changes using `git status --short --branch`, staged and unstaged diffs, and relevant untracked files. Distinguish earlier hunks even when a writer will touch the same file.

For multi-step work, keep a short run record in a fresh directory under `$TMPDIR` or `/tmp`. Record the user's request, numbered observable criteria, baseline, worker IDs and owners, dependencies, check results and open findings. Give workers absolute paths to any shared briefs. Update the record when the request changes, preserve criterion IDs, and use it to resume after interruption. Keep orchestration notes outside lcr's saved review conversations.

| Request          | Dispatch and stopping point                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| One exact edit   | One writer, focused verification, then repository checks.                                                                     |
| A feature or fix | Plan by criterion, dispatch writers, run checks, verify acceptance, exercise runtime criteria and review the integrated diff. |
| Acceptance only  | Give an independent reader the request, criteria, baseline and current tree. Return evidence per criterion.                   |
| Runtime QA only  | Give a reader the scenarios and applicable ui-testing guidance. Return observed results and blockers.                         |
| Review only      | Give a reader the requested scope and the [deep-review skill](../deep-review/SKILL.md). Return its findings.                  |

Route requests to apply saved lcr feedback through apply-lcr as required by AGENTS.md. A child receiving a scoped brief carries out its own assignment without starting more workers.

## Dispatch

Use one writer for coupled work. Split independent changes by feature or file ownership. Write down any shared type, data shape or function signature before starting workers that depend on it. Assign shared registries, lockfiles, generated files and the build stamp to a single owner. Start writers together only when their paths and command side effects are disjoint. Sequence any remaining dependencies. One scout can answer a specific unknown with file and line evidence.

Give each writer the goal, owned paths, relevant skills, agreed interfaces, criterion IDs and verification commands. Ask for changed paths, evidence and outstanding decisions. Workers format their own files and leave staging, commits and pushes to the lead. If an interface or ownership needs to change, coordinate with the other owners first. Inspect the actual diff when a writer returns. Resolve any unexpected overlap against the baseline without discarding user edits.

## Check and review the integrated tree

1. Once writers finish, run the [check job](scripts/check.sh) from the checkout root with `bash .agents/skills/orchestrate/scripts/check.sh`. It runs the repository check and exercises the compiled standalone. Add the browser or source interaction suites indicated by docs/development.md for the affected behavior. Run shared builds and Playwright jobs serially when their output paths collide.
2. Give an acceptance reader the original requirements and scope in a fresh context (use `fork_turns="none"` where supported). Withhold writer conclusions. Ask for MET, NOT_MET or NEEDS_QA per criterion, with code/test evidence or the exact scenario to exercise. For runtime criteria, use ui-testing and a disposable fixture. Record expected versus observed behavior and any unavailable prerequisites.
3. Dispatch a fresh reviewer with the deep-review skill, base, scope and shared contracts. Assign stable IDs to findings. Send actionable findings to their owning writer. Check disputed findings against the request and code. After edits, rerun affected checks and have the reader revisit each affected criterion or finding. Record the integrated revision and working-tree scope with each verdict. A pass on an earlier tree needs revalidation wherever the edits could affect it.
4. For a multi-step implementation, save the check and gate reports in the run directory and dispatch verify with their paths, the criteria and the run record. Resolve any evidence gaps it identifies. Before finishing, reconcile the criteria, runtime evidence, findings and actual diff. Record any skipped check and its reason. If repeated attempts produce the same unresolved blocker, report the missing input or capability. For implementation work, follow the repository's commit and push instructions after validation. For a report-only request, finish with the report.

Tell the user what landed or was reviewed, the checks actually run, any unresolved criterion or finding, and the commit or run-record location when relevant.
