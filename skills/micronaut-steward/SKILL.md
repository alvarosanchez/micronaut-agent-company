---
name: micronaut-steward
description: Weekly care of the agent company's queue on GitHub - close abandoned feedback requests and external pull requests, hand stalled work back to its agent once, remind the person a stalled item waits on, prune shared memory - so nothing waits on nobody.
license: MIT
---

# Micronaut steward

The repositories in scope are the ones the agents' routes cover: every public repository of `micronaut-projects` (private ones are skipped). Use `search_repository_items` with `organization` `micronaut-projects` (instead of `repository`) for every list below, so one search covers every public repository; each item names its repository, which every later call on it takes. Use GitHub's search syntax in `query`, and `state` and `type` as the tool describes. The weekly limits below spread a large first pass over several weeks. Dates are UTC; `<30d>` and `<7d>` stand for the date 30 and 7 days ago, as `YYYY-MM-DD`.

Every stalled item ends this run with a next action and a named owner: its agent (a requeue) or a person (a reminder that @-mentions them). A list nobody reads is not an action.

Every comment you write ends with the marker of its situation on its own line, such as `<!-- cliponaut-steward:awaiting-validation -->`. Before acting on an item, read its comments: when one already carries that marker, skip the item for that situation.

## 1. Abandoned feedback requests

Search `label:"status: awaiting feedback" updated:<<30d>`, type `issue`, state `open`. For each, newest first, read it with `get_issue` and `list_issue_comments` and skip it unless all of these hold: the last comment is the App's feedback request, more than 30 days old; the author has not commented since; nobody reopened it; it has no other `status:` label. Then comment once (`add_issue_comment`, with `llmModel`):

> Closing this as there was no reply to the request above in 30 days. Comment with the details and it will be looked at again.

with marker `feedback-closed`,

and close it with `update_issue`, `state` `closed`, `stateReason` `not_planned`, removing `status: awaiting feedback`. A reply from the author later wakes the QA Engineer as usual. At most 20 a week.

## 2. Who owns an item

The person to @-mention is, in this order: the item's assignees; for a pull request, its requested reviewers; else the last maintainer (author association owner, member or collaborator) who commented on it. When none exists, mention nobody, skip the item and count it as unowned in the summary. Never mention the item's external author for a maintainer's decision.

## 3. Work stalled with an agent

Hand it back once with `requeue_for_agent` (the `reason` is one line on what stalled). When its answer says the item was requeued before, the agent failed twice: comment once with marker `agent-stalled`, @-mentioning the owner (step 2), with what stalled and the earlier comment or run that shows it, and add `status: awaiting validation` to an issue.

- Open issues with `status: in progress` and no other `status:` label, no assignee who is a person, updated before `<7d>`: a triage run stopped without finishing. Remove `status: in progress` (`update_issue`), then route `triage-acknowledged-issue` for an external author, `triage-maintainer-issue` for a maintainer.
- Open issues with `status: acknowledged` and no other `status:` label, no `type: enhancement`, `type: improvement` or `type: breaking`, and no assignee who is a person, updated before `<7d>`: triage never happened. Route `triage-acknowledged-issue` for an external author, `triage-maintainer-issue` for a maintainer.
- Open issues with `status: validated`, no assignee who is a person, updated before `<7d>`, that no open pull request links (search `<issue number> in:body type:pr state:open`): the Engineer did not pick them up or stopped. When the issue also has `status: in progress`, remove it first (`update_issue`): the Engineer that set it stopped without a pull request. Then route `fix-validated-issue`.
- The agents' open pull requests (`is:pr is:open author:app/cliponaut`) whose checks finished with a failure and with no commit for 7 days: route `fix-ci`.

## 4. Work waiting on a person

An item gets at most one Steward comment per run. Go through sections 3, 4 and 5 in that order, and skip in a later section every item that an earlier one already requeued or commented on: a pull request waiting on its reviewer is not also waiting on its author.

One comment each, @-mentioning the owner (step 2), saying in one or two sentences what they need to decide or do, with the marker in brackets:

- Open issues with `status: awaiting validation` updated before `<7d>` (`awaiting-validation`).
- Open pull requests of any author but bots, not drafts, with a review requested and no review for 7 days (`review-waiting`): mention the requested reviewers.
- Open pull requests approved, with green checks and no conflict, not merged for 7 days (`merge-waiting`): mention the approver.
- The agents' open pull requests with no commit, review or comment for 7 days that step 3 did not requeue (`agent-pr-idle`): mention the requested reviewers.

## 5. Pull requests waiting on their author

External authors (author association other than owner, member or collaborator, and not a bot):

- Changes requested by a maintainer or the Reviewer, failing checks, or a merge conflict, and no commit or comment from the author for 30 days: comment once (`author-reminder`), politely, with what is missing and that the pull request will be closed in 30 days without an answer.
- An `author-reminder` comment older than 30 days, with no commit or comment from the author since: comment once (`author-closed`) that it is closed for now and can be reopened with the changes, then close it (`update_pull_request`, `state` `closed`). Change nothing else on it.

Maintainers' pull requests are never closed, and the Steward never reminds a maintainer about their own idle pull request: they know where it stands.

## One-off: stale sweep

Only when your task asks for the stale sweep, and instead of the weekly pass. It closes open issues and external pull requests in public repositories with no activity for two years, as Álvaro decided on 2026-11-30. It skips maintainers' items (every organization member, from the maintainers file the task names, since GitHub hides private members from the script's anonymous reads), bots' items, assigned items, items anyone ever reopened, and anything `status: acknowledged`, `status: validated` or `status: in progress`. Each item gets one comment, `status: stale` and `closed: stale`, and is closed (issues as not planned). The script decides; do not read the items. Run it as shipped, never a copy you changed; if it fails in a way a rerun does not fix, finish with the failure in the summary.

```bash
node <skill-directory>/scripts/stale-sweep.mjs --maintainers <file> [--repo micronaut-projects/<name>] --limit 40
```

Pass `--maintainers` the file path the task names. When the task names none, do not run the sweep: finish with `Stale sweep: not run, no maintainers file`. Run it with the `--repo` the task names, or without one for the whole organization. Repeat until its summary shows `remaining` 0, at most 10 times in one run. Closed items drop out of the search, so a rerun continues where the last one stopped. When its summary shows `rateLimited` true, stop rerunning: the reopen check reads GitHub anonymously, 60 requests an hour, and the board reruns the task later. When it exits with `2`, some items failed: run it once more. Then finish with the summary line `Stale sweep: closed <n>, failed <n>, remaining <n>` (add `, rate limited` when it was).

## 6. Memory

`recall_memories` per repository with the words `triage`, `fix`, `review`. Forget (`forget_memory`) a note that duplicates another one (keep the newer), names a branch, file or class that no longer exists (check with `get_pull_request` or the issue it cites when one is named), or holds anything that looks like a secret or personal data. At most 10 removals a week; count them in the summary.

## 7. Finish

Write one line to `$PAPERCLIP_RUN_SCRATCH_DIR/summary.md`: `Closed <n> issues and <n> pull requests, requeued <n>, reminded <n>, unowned <n>, memory notes removed <n>.` and finish with it. No report: every finding above already became an action.
