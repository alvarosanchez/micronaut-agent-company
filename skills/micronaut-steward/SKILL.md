---
name: micronaut-steward
description: Weekly care of the agent company's queue on GitHub - close abandoned feedback requests, find stalled handoffs and idle agent pull requests, prune shared memory - and write one short report for the board.
license: MIT
---

# Micronaut steward

The repositories in scope are the ones the agents' routes cover; start with `micronaut-projects/micronaut-serialization` until the board widens them. Use `search_repository_items` for every list below (GitHub's search syntax in `query`, `state` and `type` as the tool describes). Dates are UTC; `<30d>` and `<7d>` stand for the date 30 and 7 days ago, as `YYYY-MM-DD`.

## 1. Abandoned feedback requests

Search `label:"status: awaiting feedback" updated:<<30d>`, type `issue`, state `open`. For each, newest first, read it with `get_issue` and `list_issue_comments` and skip it unless all of these hold: the last comment is the App's feedback request, more than 30 days old; the author has not commented since; nobody reopened it; it has no other `status:` label. Then comment once (`add_issue_comment`, with `llmModel`):

> Closing this as there was no reply to the request above in 30 days. Comment with the details and it will be looked at again.

and close it with `update_issue`, `state` `closed`, `stateReason` `not_planned`, removing `status: awaiting feedback`. A reply from the author later wakes the QA Engineer as usual. At most 20 a week.

## 2. Stalled handoffs

Count, and list up to five of each with links:

- `label:"status: validated" -label:"type: enhancement" no:assignee` open issues updated before `<7d>` that no open pull request links to (search `<issue number> in:body type:pr state:open` when unsure): the Engineer did not pick them up or gave up.
- `label:"status: acknowledged"` open issues with no `status:` label but that one, updated before `<7d>`: triage did not happen.
- `label:"status: awaiting validation"` open issues updated before `<7d>`: waiting on a maintainer.

## 3. Agent pull requests

Search `is:pr is:open author:app/cliponaut`. For each, from `get_pull_request` and its checks: idle (no commit, review or comment for 7 days), failing CI, or approved and waiting for a merge. List them with links. Do not comment on them.

## 4. Memory

`recall_memories` per repository with the words `triage`, `fix`, `review`. Forget (`forget_memory`) a note that duplicates another one (keep the newer), names a branch, file or class that no longer exists (check with `get_pull_request` or the issue it cites when one is named), or holds anything that looks like a secret or personal data. At most 10 removals a week; list each in the report with the reason.

## 5. The report

Write it to `$PAPERCLIP_RUN_SCRATCH_DIR/report.md`, under 300 words, for an executive reader: outcomes first, no per-run detail.

```
## Agent company, week <ISO week>

<two sentences: what moved this week and what needs a maintainer>

| | This week |
| --- | --- |
| Issues triaged by the QA Engineer | <n> |
| Bugs reproduced | <n> |
| Fix pull requests opened / merged | <n> / <n> |
| Pull requests reviewed by the Reviewer | <n> |
| Issues closed after 30 days without feedback | <n> |

Needs a maintainer: <the stalled handoffs and pull requests of steps 2 and 3, with links, at most ten lines>

Memory: <removals, or "no changes">
```

Count "this week" with searches over the last 7 days: triage comments are App comments on issues (`commenter:app/cliponaut type:issue updated:>=<7d>`), reproductions are issues that got `status: validated` with a `cliponaut/issue-` link, fix pull requests are `author:app/cliponaut created:>=<7d>` and `merged:>=<7d>`, reviews are `reviewed-by:app/cliponaut type:pr updated:>=<7d>`. When a number cannot be found, write `n/a`; never guess.
