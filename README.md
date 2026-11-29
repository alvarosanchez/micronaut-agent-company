# Micronaut Agent Company

An importable [Paperclip](https://paperclip.ing) company that gives every human pull request in the `micronaut-projects` GitHub organization an AI first pass before maintainers review it, and triages incoming issues.

Version 4 is event-driven. GitHub is the system of record and Paperclip only runs agents:

1. The Cliponaut GitHub App sends its webhooks to the [paperclip-github-plugin](https://github.com/alvarosanchez/paperclip-github-plugin).
2. The plugin verifies each delivery, matches it against the company's event routes, waits until CI has finished on the pull request's head commit, and wakes the agent once per commit with a short prompt naming the event. The wake runs on a hidden Paperclip operation issue (plugin 0.21 or newer), which the agent closes as its last step.
3. The agent prepares the diff with a script, reviews it, and publishes the result on GitHub through the plugin's tools, acting as the App.

Versions 1 to 3 ran a feature-delivery pipeline on synced Paperclip issues. Version 4 replaces it.

## Agents

| Agent | Adapter | Wakes for | Writes to GitHub |
| --- | --- | --- | --- |
| Reviewer | `codex_local`, `cli` engine, `gpt-6.2-astra`, high effort | CI finished on an open, non-draft human pull request; a comment that mentions the App | One review with inline findings, the `AI first pass` check, a raised `risk-tier:` label |
| QA Engineer | `codex_local`, `cli` engine, `gpt-6.2-sol`, medium effort | A `type:` label from the issue-type workflow on a maintainer's issue; `status: acknowledged` from a maintainer on an external issue; the reporter's reply on an issue awaiting feedback | One triage comment, `status:` and `closed:` labels, closing questions, duplicates and already-fixed reports |

Both run one at a time (`maxConcurrentRuns: 1`). Reproduction in a build sandbox, the Engineer and a weekly Steward routine follow.

## What the QA Engineer does

- Runs `skills/micronaut-issue-triage/scripts/triage-context.mjs`, which reads the issue form, the reported version, what a bug report is missing, links (never run), security words, duplicate search queries, and the repository's latest release and fix branch from a blobless mirror. No model tokens are spent on this.
- Takes one outcome per run: points a security report to `SECURITY.md`; answers and closes a question; closes a clear duplicate or an already-fixed report with the link; asks for missing details and labels `status: awaiting feedback`; or comments a triage summary and labels a bug `status: awaiting validation` and other work `status: validated`. Feature requests are left to maintainers.
- Never runs anything from a report on the host, never sets `type:` or `priority:` labels, and never touches pull requests.

## What the Reviewer does

- Runs `skills/micronaut-pr-review/scripts/review-context.mjs`, which keeps a blobless mirror of the repository on the host and writes the diff to review: only the change since the last reviewed commit when that is safe, without lock files, the Gradle wrapper or generated sources, and checked against a size budget. No model tokens are spent on this.
- Reviews against Micronaut's bar (binary compatibility on patch and minor branches, tests, docs, compile-time over reflection, GraalVM, security, build hygiene) and the repository's own `AGENTS.md`.
- Posts one review: `REQUEST_CHANGES` when a finding is blocking, `COMMENT` otherwise. Each inline comment starts with `<blocking|non-blocking> · <category> · <area>:` so scripts can count findings by the four KPI categories (correctness, design, clarification, style).
- Completes the `AI first pass` check: `failure` while a blocking finding is open, `success` otherwise, `neutral` when the pull request is too large for one pass.
- May raise a `risk-tier:` label, never lower it. Never approves, merges or resolves threads.
- Recalls and saves short notes in the company memory the plugin provides (`recall_memories`, `remember_memory`), so repository conventions and explained false positives carry over between runs.

## Deploying

Requires a Paperclip instance with a paperclip-github-plugin release that has GitHub App sign-in, webhook routes and the memory tools, and the Codex CLI 0.169 or newer signed in on the host.

The Reviewer runs the container's `codex` in Codex's own `workspace-write` sandbox, because a ChatGPT workspace policy can forbid bypassing it. That sandbox uses bubblewrap, which Docker's default seccomp and AppArmor profiles (and Ubuntu's `kernel.apparmor_restrict_unprivileged_userns`) block. Give the Paperclip server container a seccomp profile that is Docker's default plus `unshare`, `setns`, `mount`, `umount2`, `pivot_root` and `clone` without `CAP_SYS_ADMIN`, and an AppArmor profile that is `docker-default` plus `userns`, `mount` and `pivot_root`, set through `security_opt` in compose. Neither `privileged` nor `unconfined` is needed.

1. Import a release of the package with Paperclip's own CLI, from any machine with Node 24 and a board login to the instance:

   ```bash
   npx paperclipai company import alvarosanchez/micronaut-agent-company --ref v4.0.0 --target new --dry-run
   npx paperclipai company import alvarosanchez/micronaut-agent-company --ref v4.0.0 --target new
   ```

2. In the plugin's settings for the company, choose **GitHub App** access and enter the Cliponaut App's ID and private key.
3. Under **GitHub events**, generate the webhook secret, then set the App's webhook URL to `https://<paperclip host>/api/plugins/paperclip-github-plugin/webhooks/github` with that secret, and subscribe the App to *Pull request*, *Issue comment*, *Pull request review comment*, *Check suite* and *Workflow run* events.
4. Add the routes, with the Reviewer's and the QA Engineer's agent ids (the QA routes need plugin 0.22 or newer):

   ```json
   [
     {
       "id": "first-pass",
       "event": "ci_completed",
       "agentId": "<reviewer agent id>",
       "repositories": ["micronaut-projects/*"]
     },
     {
       "id": "ask-reviewer",
       "event": "issue_comment",
       "agentId": "<reviewer agent id>",
       "repositories": ["micronaut-projects/*"]
     },
     {
       "id": "ask-reviewer-inline",
       "event": "pull_request_review_comment",
       "agentId": "<reviewer agent id>",
       "repositories": ["micronaut-projects/*"]
     },
     {
       "id": "triage-maintainer-issue",
       "event": "issues",
       "agentId": "<qa engineer agent id>",
       "repositories": ["micronaut-projects/micronaut-serialization"],
       "authorTrust": "maintainer",
       "handoffLabels": ["type: bug", "type: regression", "type: docs", "type: dependency-upgrade", "type: task", "type: question"]
     },
     {
       "id": "triage-acknowledged-issue",
       "event": "issues",
       "agentId": "<qa engineer agent id>",
       "repositories": ["micronaut-projects/micronaut-serialization"],
       "authorTrust": "external",
       "handoffLabels": ["status: acknowledged"]
     },
     {
       "id": "triage-feedback",
       "event": "issue_comment",
       "agentId": "<qa engineer agent id>",
       "repositories": ["micronaut-projects/micronaut-serialization"],
       "requireMention": false,
       "requiredLabels": ["status: awaiting feedback"],
       "maxWakesPerExternalAuthorPerDay": 5
     }
   ]

   The QA routes start on the pilot repository; widen `repositories` to `micronaut-projects/*` once the pilot holds. Subscribe the App to *Issues* events too.
   ```

5. Give each agent a tool-access grant for the plugin tools listed in `skills/paperclip-plugin-tools/SKILL.md`.
6. Run `git init -q` in each agent's home (`<instance>/workspaces/<agent id>`) as the Paperclip user. Otherwise Codex's sandbox leaves an empty `.git` placeholder there, and Paperclip refuses to start later runs in that folder (`workspace_git_source_unproven`), such as its follow-up runs and the plugin's retries.

## Updating

The package is the source of truth; no plugin syncs it. After a release, apply it to the live company through Paperclip's board import API. The CLI's `company import --target existing --collision replace` does not work for this: it uses the safe import route, which refuses `replace` for an existing company (HTTP 403).

Preview first, with a board API key of an instance admin. Run it on the Paperclip host against the local port (`PAPERCLIP_URL=http://127.0.0.1:3200` on Cliponaut): Cloudflare in front of the public URL blocks most non-browser clients.

```bash
curl -sS -X POST "$PAPERCLIP_URL/api/companies/import/preview" \
  -H "Authorization: Bearer $PAPERCLIP_BOARD_KEY" -H 'Content-Type: application/json' \
  -d '{"source":{"type":"github","url":"https://github.com/alvarosanchez/micronaut-agent-company/tree/v<version>"},
       "target":{"mode":"existing_company","companyId":"<company id>"},
       "include":{"company":true,"agents":true,"skills":true},
       "agents":"all","collisionStrategy":"replace"}'
```

Check that the preview only updates the agents and skills you expect, then send the same body to `/api/companies/import`.

Then fix up each updated agent by hand; Paperclip 2026.1117 gets two things wrong on an import into an existing company:

- It clears the managed-instructions fields of the agent's adapter config (`instructionsBundleMode` `managed`, `instructionsEntryFile` `AGENTS.md`, `instructionsRootPath`, `instructionsFilePath`). Note them before the import and set them back afterwards.
- It does not replace an `AGENTS.md` that already exists. Write the package's `agents/<agent>/AGENTS.md`, without its frontmatter, through Paperclip's revision API: `PUT /api/agents/<agent id>/instructions-bundle/file` with the bundle's current revision as `baseRevisionId`.

Check the agent's instructions in the Paperclip UI afterwards: an agent left on the old `AGENTS.md` keeps the previous release's behaviour.

`replace` updates agents and skills with the same name in place, so the Reviewer keeps its agent id and the event routes keep working. It also overwrites edits made to them in the Paperclip UI, including a model changed there. Renaming an agent creates a new one: update the event routes to its new id and remove the old agent by hand.

## Development

```bash
npm ci
npm test
```

`npm run test:unit` runs the policy tests and the script tests. `node scripts/verify-paperclip-import.mjs` imports the package into a throwaway Paperclip instance and checks the export round trip; it needs Node 24.11 or newer.
