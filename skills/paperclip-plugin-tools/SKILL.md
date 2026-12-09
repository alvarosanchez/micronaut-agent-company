---
name: paperclip-plugin-tools
description: Call GitHub plugin tools (reviews, check runs, labels, comments, agent branches, pull requests, the build sandbox, shared memory) from an agent run through Paperclip's tool gateway with one deterministic command.
license: MIT
---

# Paperclip plugin tools

Every GitHub action goes through the GitHub plugin's tools, which act as the Cliponaut GitHub App. Call them with the bundled script; never write curl calls for the gateway and never use `gh` or a personal token.

```bash
node <skill-directory>/scripts/plugin-tool.mjs call paperclip-github-plugin:get_pull_request \
  --params '{"repository":"micronaut-projects/micronaut-core","pullRequestNumber":12345}'
```

For parameters longer than a line, write them to a JSON file in `$PAPERCLIP_RUN_SCRATCH_DIR` and pass `--params-file <path>`. The parameters of every tool are listed below, so you do not need to look them up. `plugin-tool.mjs list` prints one line per tool this agent may call, and `plugin-tool.mjs list --schemas <tool>` prints a tool's full schema; use them only when a call is refused for a parameter you cannot place.

The script builds the exact `POST /api/plugins/tools/execute` body from `PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY`, `PAPERCLIP_AGENT_ID`, `PAPERCLIP_RUN_ID` and `PAPERCLIP_COMPANY_ID`. Runs woken by GitHub events belong to no project, so no `projectId` is sent.

End every run with `plugin-tool.mjs finish`. A run woken by the GitHub plugin works on a hidden wake issue (`PAPERCLIP_TASK_ID`), and `finish` sets it to done; a run with no task has nothing to close. It is the only Paperclip issue change an agent of this company makes.

Exit codes: `0` success, `1` usage or environment error, `2` the gateway denied the call or the tool returned an error. On `2`, read the printed payload: `deny_default` means this agent has no tool-access grant for that tool, which is a deployment gap to report, not something to work around.

Tools the agents of this company use, all with `repository` as `owner/repo`. Each agent's grant holds only its own column; a call to any other tool is denied.

| Tool | Use | Reviewer | QA Engineer | Engineer | Steward | Security Reviewer |
| --- | --- | --- | --- | --- | --- | --- |
| `get_pull_request` | State, draft flag, head SHA, base branch, labels, whether it comes from a fork, requested reviewers and teams, who approved | yes | yes | yes | yes | yes |
| `list_pull_request_files`, `get_pull_request_checks` | Changed files; check runs and their results | | | yes | yes | |
| `list_pull_request_review_threads` | Earlier findings and maintainer answers | yes | | yes | | yes |
| `reply_to_review_thread` | Answering a review thread on its own pull request | | | yes | | |
| `create_check_run`, `update_check_run` | The `AI review` check on the head of the App's own pull requests | yes | | | | |
| `submit_pull_request_review` | One review, `COMMENT`, `REQUEST_CHANGES` or `APPROVE` (needs `commitId`), with inline comments | yes | | | | yes |
| `add_pull_request_labels`, `remove_pull_request_labels` | Raising a `risk-tier:` label | yes | | | | |
| `approve_pull_request_workflows` | Approving a first-time contributor's held fork CI, behind the plugin's fixed gate | yes | | | | |
| `add_issue_comment` | A comment on a pull request or issue | yes | yes | yes | yes | yes |
| `get_issue`, `list_issue_comments` | The issue, its author's association, labels, assignees and comments | yes | yes | yes | yes | |
| `search_repository_items` | Duplicate candidates; pull requests that already fix an issue | | yes | yes | yes | yes |
| `update_issue` | Adding or removing `status:` and `closed:` labels, closing with a native reason; removing or restoring `status: in progress` | | yes | yes | yes | |
| `push_branch_files` | Commits on the issue's `cliponaut/issue-<issue>` branch; the Engineer's merges of the pull request's base (`mergeBranch`) | | yes | yes | | |
| `create_pull_request` | One pull request from `cliponaut/issue-<issue>` | | | yes | | |
| `request_pull_request_reviewers` | The Engineer asking the maintainers who know the issue to review its new pull request, once; the Reviewer asking the `reviewers` team on a T1 or T2 fork pull request | yes | | yes | | |
| `list_organization_projects`, `add_pull_request_to_project` | Adding the Engineer's new pull request to the Platform release boards, once | | | yes | | |
| `run_in_sandbox`, `get_sandbox_run` | Gradle tasks for a pushed commit in the build sandbox | | yes | yes | | |
| `sync_private_mirror` | Bringing the plugin's read-only mirror of a private repository the plugin config lists up to date; only the review context script calls it, and no token reaches you | | | | | yes |
| `delete_agent_branch` | Deleting your own `cliponaut/` branch when it is no longer needed (refused while an open pull request uses it) | | yes | yes | | |
| `retry_later` | Handing an issue back to the backlog after an infrastructure failure (at most 3 times per issue) | | yes | yes | | |
| `requeue_for_agent` | Waking another route's agent once on work that stalled with it | | | | yes | |
| `update_pull_request` | Closing an external pull request its author abandoned (only `state`); adding `Fixes #<issue>` to another pull request that fully covers a validated issue (only `body`) | | | yes | yes | |
| `recall_memories`, `remember_memory`, `forget_memory` | The company memory shared by all agents | yes | yes | yes | yes | recall only |

## Parameters

Required first; `?` marks optional ones. `repository` is always `owner/repo`.

- `add_issue_comment`: `repository` string, `body` string, `issueNumber` integer
- `add_pull_request_to_project`: `repository` string, `pullRequestNumber` integer, `projectId` string (from `list_organization_projects`), or `organization` string with `projectNumber` integer
- `add_pull_request_labels`: `repository` string, `labels` [string], `pullRequestNumber` integer
- `approve_pull_request_workflows`: `repository` string, `pullRequestNumber` integer
- `create_check_run`: `repository` string, `name` string, `text?` string, `title?` string, `status?` queued|in_progress|completed, `headSha?` string, `summary?` string, `conclusion?` success|failure|neutral|cancelled|skipped|timed_out|action_required, `detailsUrl?` string, `externalId?` string, `pullRequestNumber?` integer
- `create_pull_request`: `repository` string, `base` string, `body` string, `head` string, `title` string, `draft?` boolean, `labels?` [string]
- `delete_agent_branch`: `repository` string, `branch` string
- `forget_memory`: `repository` string, `topic` string
- `get_issue`: `repository` string, `issueNumber` integer
- `get_pull_request_checks`: `repository` string, `pullRequestNumber` integer
- `get_pull_request`: `repository` string, `pullRequestNumber` integer
- `get_sandbox_run`: `runId` string, `waitSeconds?` integer
- `list_issue_comments`: `repository` string, `issueNumber` integer
- `list_organization_projects`: `organization` string, `query?` string, `includeClosed?` boolean, `limit?` integer
- `list_pull_request_files`: `repository` string, `pullRequestNumber` integer
- `list_pull_request_review_threads`: `repository` string, `pullRequestNumber` integer
- `push_branch_files`: `repository` string, `files` [{path: string, delete?: boolean, content?: string}], `branch` string, `message` string, `baseBranch?` string, `expectedHeadSha?` string, `mergeBranch?` string
- `recall_memories`: `repository` string, `tags?` [string], `limit?` integer, `query?` string
- `remember_memory`: `repository` string, `topic` string, `content` string, `tags?` [string]
- `remove_pull_request_labels`: `repository` string, `labels` [string], `pullRequestNumber` integer
- `reply_to_review_thread`: `body` string, `threadId` string
- `request_pull_request_reviewers`: `repository` string, `pullRequestNumber` integer, `userReviewers` [string]
- `requeue_for_agent`: `repository` string, `number` integer, `reason` string, `routeId` string
- `retry_later`: `repository` string, `reason` string, `issueNumber` integer
- `run_in_sandbox`: `repository` string, `ref` string, `tasks` [string], `tests?` [string], `waitSeconds?` integer
- `search_repository_items`: `repository` string (or `organization` string instead: every public repository of that organization, plugin 0.41 or newer), `query` string, `type?` issue|pull_request|all, `limit?` integer, `state?` open|closed|all, `author?` string, `labels?` [string], `assignee?` string
- `sync_private_mirror`: `repository` string, `waitSeconds?` integer (0 to 20)
- `submit_pull_request_review`: `repository` string, `body` string, `pullRequestNumber` integer, `event?` COMMENT|REQUEST_CHANGES|APPROVE, `comments?` [{body: string, line: integer, path: string, side?: LEFT|RIGHT, startLine?: integer, startSide?: LEFT|RIGHT}], `commitId?` string
- `update_check_run`: `repository` string, `checkRunId` integer, `text?` string, `title?` string, `status?` queued|in_progress|completed, `summary?` string, `conclusion?` success|failure|neutral|cancelled|skipped|timed_out|action_required, `detailsUrl?` string, `externalId?` string
- `update_issue`: `repository` string, `issueNumber` integer, `body?` string, `state?` open|closed, `title?` string, `addLabels?` [string], `setLabels?` [string], `stateReason?` completed|not_planned|duplicate|reopened, `addAssignees?` [string], `removeLabels?` [string], `setAssignees?` [string], `milestoneNumber?` integer|null, `removeAssignees?` [string], `duplicateIssueNumber?` integer
- `update_pull_request`: `repository` string, `pullRequestNumber` integer, `base?` string, `body?` string, `state?` open|closed, `title?` string, `labels?` [string], `isDraft?` boolean
