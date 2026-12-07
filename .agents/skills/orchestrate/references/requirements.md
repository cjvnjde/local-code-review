# Requirements file

`requirements.md` in the run folder. The acceptance agent judges the change against it and sees nothing else of the conversation, so it has to stand on its own.

## Format

```markdown
# Requirements

Start: <commit the change is measured from>
Predates the run: <paths that were already modified, or "nothing">

## Request

<each source under a line that names it: "User:", "User, answering <question>:", "<ticket key> description:">

## Criteria

1. <criterion>
2. <criterion>

## Out of scope

<what the user excluded, in their words, or "nothing stated">
```

`agents.sh init` prints the start commit and the file that lists the paths changed before the run. For a branch that already holds the change, `Start:` is its merge base with the review base and nothing predates the run.

## Rules

- Copy the Request; never paraphrase or trim it. Include every user message that says what to build or fix, each answer the user gave to a question about it, and the description and acceptance criteria of a ticket the request points to. Where the user's message and the ticket differ, the message wins. A screenshot or design goes in as its path or link, with the user's sentence about it.
- One criterion is one observable result: what the user sees or the code does, and under which condition. "The Save button is disabled while the request is pending", not "add `isPending` to `SaveButton`".
- Every ask in the Request has at least one criterion. Add no criterion the Request doesn't state: no states, controls, copy or edge cases of your own.
- A bug fix starts with the reported symptom no longer occurring, under the conditions it was reported with.
- A part of the Request you can't state as a checkable criterion is a question for the user, not a guess.
- Numbers never change once a writer has started. When the user adds or changes an ask, append their message to Request and append new criteria; mark a replaced one `(withdrawn: replaced by <n>)`.
- Never edit a criterion to match what was built. A criterion changes only when the user changes the request, or when it misstates the Request.
- Leave out secrets and private records.
