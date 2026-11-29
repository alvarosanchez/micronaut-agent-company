---
name: paperclip-plugin-tools
description: Call GitHub plugin tools (reviews, check runs, labels, comments, shared memory) from an agent run through Paperclip's tool gateway with one deterministic command.
license: MIT
---

# Paperclip plugin tools

Every GitHub action goes through the GitHub plugin's tools, which act as the Cliponaut GitHub App. Call them with the bundled script; never write curl calls for the gateway and never use `gh` or a personal token.

```bash
node <skill-directory>/scripts/plugin-tool.mjs call paperclip-github-plugin:get_pull_request \
  --params '{"repository":"micronaut-projects/micronaut-core","pullRequestNumber":12345}'
```

For parameters longer than a line, write them to a JSON file in `$PAPERCLIP_RUN_SCRATCH_DIR` and pass `--params-file <path>`. `plugin-tool.mjs list` prints the tools this agent may call and their parameter schemas.

The script builds the exact `POST /api/plugins/tools/execute` body from `PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY`, `PAPERCLIP_AGENT_ID`, `PAPERCLIP_RUN_ID` and `PAPERCLIP_COMPANY_ID`. Runs woken by GitHub events belong to no project, so no `projectId` is sent.

End every run with `plugin-tool.mjs finish`. A run woken by the GitHub plugin works on a hidden wake issue (`PAPERCLIP_TASK_ID`), and `finish` sets it to done; a run with no task has nothing to close. It is the only Paperclip issue change an agent of this company makes.

Exit codes: `0` success, `1` usage or environment error, `2` the gateway denied the call or the tool returned an error. On `2`, read the printed payload: `deny_default` means this agent has no tool-access grant for that tool, which is a deployment gap to report, not something to work around.

Tools the agents of this company use, all with `repository` as `owner/repo`:

| Tool | Use |
| --- | --- |
| `get_pull_request` | State, draft flag, head SHA, base branch, labels |
| `list_pull_request_review_threads` | Earlier findings and maintainer answers |
| `create_check_run`, `update_check_run` | The `AI first pass` check on the head commit |
| `submit_pull_request_review` | One review, `COMMENT` or `REQUEST_CHANGES`, with inline comments; approving is refused |
| `add_pull_request_labels`, `remove_pull_request_labels` | Raising a `risk-tier:` label |
| `add_issue_comment` | Answering a mention on a pull request or issue; the QA Engineer's triage comment |
| `get_issue`, `list_issue_comments` | The issue, its author's association, labels, assignees and comments |
| `search_repository_items` | Duplicate candidates among issues and pull requests |
| `update_issue` | Adding or removing `status:` and `closed:` labels, closing with a native reason |
| `recall_memories`, `remember_memory`, `forget_memory` | The company memory shared by all agents |

Pass `llmModel` with the model you run on to every tool that writes text to GitHub (`submit_pull_request_review`, `add_issue_comment`, `update_issue` with a body), so the AI-authorship footer names it.
