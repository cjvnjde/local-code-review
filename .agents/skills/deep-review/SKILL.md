---
name: deep-review
description: Review an lcr change or branch for concrete regressions across Git, persistence, server, browser and standalone boundaries. Use for a requested in-depth code review or the review stage of orchestrated work.
---

# Deep review of lcr changes

Start with the user's requested behavior and review target. For a branch, resolve the requested base (the PR target when known) with `git merge-base HEAD <base>`. Review commits since that point, staged and unstaged changes, and relevant untracked files. For a working-tree or commit review, use that scope directly. State the comparison you actually used. When a branch base is ambiguous, inspect upstream and remote HEAD before choosing one. Account for earlier user changes separately when the lead supplied a run baseline.

Read AGENTS.md and use docs/development.md to locate the changed entry points and relevant skills. Trace a changed path from its caller through the implementation to its visible or persisted result. Inspect both sides of contracts shared by workers. Choose the checks that match the diff:

- For Git and Markdown persistence, follow a note through save, reload and a concurrent agent reply. Check older review data and failures partway through a write.
- For React and live updates, trace stable note identity, dirty drafts, focus and scroll position across refetches and navigation. Use ui-testing for claims that need browser evidence.
- For shared types and APIs, compare producer, validation and consumer behavior, including older or absent fields and errors. Check that server dependencies stay outside the browser bundle.
- For CLI and packaging changes, follow src/index.ts through the build script to the executable. Check asset access from a checkout-independent working directory.
- For tooling or skill changes, exercise the documented invocation and verify that its paths, flags, roles and required checks exist in the intended environment.

Read the surrounding callers and applicable tests before reporting a defect. Use a focused check when it settles a question. Keep the review report-only unless the user also requested fixes. Applying an existing saved lcr review follows apply-lcr.

Lead with findings ordered by impact. Give each a stable ID, a file and line, the triggering input or sequence, and the observed or code-supported consequence. Distinguish an unresolved question from a demonstrated regression. On a recheck, retain IDs and report each as fixed, still open or superseded. Close with scope, checks actually run and gaps. If no actionable defects surfaced, say so and identify what you verified.
