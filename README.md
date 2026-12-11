# Micronaut Agent Company

An importable [Paperclip](https://paperclip.ing) company that gives every pull request in the `micronaut-projects` GitHub organization an AI review before maintainers review it, and triages incoming issues.

Version 4 is event-driven. GitHub is the system of record and Paperclip only runs agents:

1. The Cliponaut GitHub App sends its webhooks to the [paperclip-github-plugin](https://github.com/alvarosanchez/paperclip-github-plugin).
2. The plugin verifies each delivery, matches it against the company's event routes, waits until CI has finished on the pull request's head commit, and wakes the agent once per commit with a short prompt naming the event. The wake runs on a hidden Paperclip operation issue (plugin 0.21 or newer), which the agent closes as its last step.
3. The agent prepares the diff with a script, reviews it, and publishes the result on GitHub through the plugin's tools, acting as the App.

Versions 1 to 3 ran a feature-delivery pipeline on synced Paperclip issues. Version 4 replaces it.

## Agents

| Agent | Adapter | Wakes for | Writes to GitHub |
| --- | --- | --- | --- |
| Reviewer | `codex_local`, `cli` engine, `gpt-6.2-astra`, high effort | A push to a draft human pull request (no CI wait); CI finished on an open, non-draft human pull request it has not reviewed at that commit; a comment that mentions the App | One review with inline findings, the `AI review` check on the App's own pull requests, a raised `risk-tier:` label |
| QA Engineer | `codex_local`, `cli` engine, `gpt-6.2-sol`, medium effort | A `type:` label from the issue-type workflow on a maintainer's issue; `status: acknowledged` from a maintainer on an external issue; the reporter's reply on an issue awaiting feedback | One triage comment, `status:` and `closed:` labels, closing questions, duplicates and already-fixed reports, a failing reproduction test on `cliponaut/issue-<issue>` |
| Engineer | `claude_local`, `cli` engine, `claude-opus-5-5`, medium effort, confined to its workspace and the review cache | `status: validated` on an issue; CI, reviews and comments on its own pull requests | Commits on `cliponaut/issue-<issue>`, one pull request to the fix branch, replies to reviews |
| Security Reviewer | `claude_local`, `cli` engine, `claude-fable-5-2`, high effort, on the Engineer's Claude subscription, confined to its workspace | A pull request opened, reopened, marked ready or pushed to in one of the four private security repositories; a comment there that mentions the App | One review with inline findings on the security fix |
| Steward | `codex_local`, `cli` engine, `gpt-6.2-sol`, medium effort | The `weekly-steward-report` routine, Mondays 08:00 Europe/Madrid | Closes abandoned feedback requests and external pull requests, requeues stalled agent work once, reminds the person a stalled item waits on |

All run one at a time (`maxConcurrentRuns: 1`), except the Reviewer, which runs two reviews at a time.

## What the Steward does

Nothing may wait on nobody, and nobody reads a weekly report, so the Steward turns every stalled item into an action with a named owner, once per item and situation:

- Closes, with one comment, issues whose feedback request went unanswered for 30 days, and external pull requests whose author ignored a reminder for another 30 days. Maintainers' pull requests are never closed.
- Requeues work that stalled with an agent for 7 days (acknowledged issues never triaged, validated issues with no fix, agent pull requests with red CI) through the plugin's `requeue_for_agent`. Work that stalls a second time goes to a maintainer with `status: awaiting validation` and a mention.
- Reminds the person an item waits on, by @-mention: `status: awaiting validation` issues, review requests and approved pull requests unmerged for 7 days. Maintainers are never reminded about their own idle pull requests, and an item gets at most one Steward comment per run.
- Removes duplicate or obsolete notes from the shared memory (at most 10 a week), and closes its weekly task with a one-line count.

## What the Engineer does

- Checks out `cliponaut/issue-<issue>` from the fix branch with `skills/micronaut-agent-branch/scripts/agent-branch.mjs` (a blobless clone; no token on the host), continuing on the QA Engineer's branch with its reproduction test, and makes the smallest fix in the module that owns the bug.
- Follows the repository's own `AGENTS.md` within its rules, and stops without a pull request when the fix is risky: several modules, public API, defaults or serialized forms, concurrency or lifecycle, native image without `nativeTest`, several materially different fixes, or unclear intended behaviour.
- Pushes through the plugin's `push_branch_files` and tests in the build sandbox (`run_in_sandbox`): the reproduction test, then the module's `check` and `japiCmp`, with `nativeTest`, `publishGuide` and other language test suites when the change reaches them. Never builds or runs repository code on the host.
- Opens one pull request with `create_pull_request`, in the repository's template with the review declaration filled in, comments the link on the issue, requests reviews from the maintainers who know the issue, and adds it to the Platform release boards that will ship it, once.
- Follows up only on pull requests the App opened: fixes CI and Sonar failures its change caused (a test it calls pre-existing must fail on the base branch in the sandbox too), merges the base when the pull request conflicts, answers reviews, never resolves threads, and hands over to a maintainer after five follow-up pushes.

## What the QA Engineer does

- Runs `skills/micronaut-issue-triage/scripts/triage-context.mjs`, which reads the issue form, the reported version, what a bug report is missing, links (never run), security words, duplicate search queries, and the repository's latest release and fix branch from a blobless mirror. No model tokens are spent on this.
- Takes one outcome per run: points a security report to `SECURITY.md`; answers and closes a question; closes a clear duplicate or an already-fixed report with the link; asks for missing details and labels `status: awaiting feedback`; or reproduces a bug with one failing test on `cliponaut/issue-<issue>` in the build sandbox and labels it `status: validated` (or closes it as `closed: cannot reproduce` when the test passes, deleting the branch), and labels other work `status: validated`. Feature requests are left to maintainers.
- Never runs anything from a report on the host, never sets `type:` or `priority:` labels, and never touches pull requests.

## What the Security Reviewer does

- Reviews pull requests in `micronaut-core-security`, `micronaut-data-security`, `micronaut-security-cve` and `micronaut-servlet-security`, the private repositories where vulnerability fixes are prepared before disclosure. The Reviewer and the other agents skip private repositories.
- Prepares the diff with the Reviewer's `review-context.mjs --private`: the script asks the plugin to bring its mirror of that one repository up to date (`sync_private_mirror`, plugin 0.40 or newer), reads from it through the agent's read-only mount of `/paperclip/.cache/github-private-mirrors`, and checks the head out in full in the run's scratch directory. The plugin fetches with a read-only token scoped to that repository inside its own worker, so no token reaches the agent (Paperclip redacts token-like values from tool results anyway). Paperclip's Claude sandbox keeps nothing writable between runs, so the script takes the commit last reviewed and the review count from the App's own reviews (`get_pull_request`'s `ownReviews`, plugin 0.39). `--fetch-only` writes the diff of the same fix's pull request for another release branch, to compare.
- Checks, with skill `micronaut-security-review`, that the fix removes the root cause, holds against variants and bypasses (other pipelines, encodings and configurations), releases what it allocates, has a regression test that fails without it, is secure by default, matches its backports, and carries nothing else.
- Posts one review on the head commit, `REQUEST_CHANGES` or `APPROVE` like the Reviewer. It changes no labels, creates no checks and requests no reviewers.
- Keeps what it reads on the pull request: it reads the company memory but never writes to it, and mentions nothing from these repositories anywhere else.
- Wakes on pull request events rather than finished CI, because these repositories run little or no CI on pull requests. It shares the Engineer's Claude subscription, and each runs one at a time, so at most two Claude runs share the subscription's limits.

## What the Reviewer does

- Runs `skills/micronaut-pr-review/scripts/review-context.mjs`, which keeps a blobless mirror of the repository on the host and writes the diff to review: only the change since the last reviewed commit when that is safe, without lock files, the Gradle wrapper or generated sources, and split between files into parts that each fit one read when it is large. No model tokens are spent on this.
- Reviews against Micronaut's bar (binary compatibility on patch and minor branches, tests, docs, compile-time over reflection, GraalVM, security, build hygiene) and the repository's own `AGENTS.md`.
- Posts one review on the head commit: `REQUEST_CHANGES` when a finding is blocking, `APPROVE` otherwise (plugin 0.35 or newer). On the App's own pull requests, which GitHub does not let it approve, the review is a comment and the verdict goes in the `AI review` check instead. Each inline comment starts with `<blocking|non-blocking> · <category> · <area>:` so scripts can count findings by the four KPI categories (correctness, design, clarification, style).
- On the App's own pull requests, completes the `AI review` check: `failure` while a blocking finding is open, `success` otherwise. The review policy counts a passing check there as the AI approval, so a T0 fix can merge after CI. Reviews large pull requests part by part instead of skipping them.
- May raise a `risk-tier:` label, never relabel it lower; its approvals carry the tier it assessed, which the risk-tier check applies above fixed floors. Approves only the commit it reviewed, with nothing blocking; never merges or resolves threads.
- Skips pull requests labelled `type: merge-up` entirely: its review routes exclude the label (`excludedLabels`), and the template's review policy lists it in `[review] skip_ai_labels`, so it does not wait for an AI review there.
- Recalls and saves short notes in the company memory the plugin provides (`recall_memories`, `remember_memory`), so repository conventions and explained false positives carry over between runs.

## Deploying

Requires a Paperclip instance with a paperclip-github-plugin release that has GitHub App sign-in, webhook routes and the memory tools, and the Codex CLI 0.169 or newer signed in on the host.

The Reviewer runs the container's `codex` in Codex's own `workspace-write` sandbox, because a ChatGPT workspace policy can forbid bypassing it. That sandbox uses bubblewrap, which Docker's default seccomp and AppArmor profiles (and Ubuntu's `kernel.apparmor_restrict_unprivileged_userns`) block. Give the Paperclip server container a seccomp profile that is Docker's default plus `unshare`, `setns`, `mount`, `umount2`, `pivot_root` and `clone` without `CAP_SYS_ADMIN`, and an AppArmor profile that is `docker-default` plus `userns`, `mount` and `pivot_root`, set through `security_opt` in compose. Neither `privileged` nor `unconfined` is needed.

1. Import a release of the package with Paperclip's own CLI, from any machine with Node 24 and a board login to the instance:

   ```bash
   npx paperclipai company import micronaut-projects/micronaut-agent-company --ref v4.0.0 --target new --dry-run
   npx paperclipai company import micronaut-projects/micronaut-agent-company --ref v4.0.0 --target new
   ```

2. In the plugin's settings for the company, choose **GitHub App** access and enter the Cliponaut App's ID and private key.
3. Under **GitHub events**, generate the webhook secret, then set the App's webhook URL to `https://<paperclip host>/api/plugins/paperclip-github-plugin/webhooks/github` with that secret, and subscribe the App to *Pull request*, *Issue comment*, *Pull request review comment*, *Check suite* and *Workflow run* events.
4. Add the routes, with each agent's id (the QA routes need plugin 0.22 or newer, the Engineer's 0.24, `approve-fork-ci` 0.31 and the App's *Actions* write permission, `skipPrivateRepositories` 0.32; the Engineer's base merges need 0.33, its project boards the App's *Projects* organization permission, read and write):

   ```json
   [
     {
       "id": "ai-review",
       "event": "ci_completed",
       "agentId": "<reviewer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "excludedAuthors": ["micronaut-build"],
       "excludedLabels": ["type: merge-up"],
       "wakeGroup": "ai-review",
       "backlogPerDay": 3
     },
     {
       "id": "ai-review-draft",
       "event": "pull_request",
       "actions": ["opened", "synchronize", "reopened", "converted_to_draft"],
       "agentId": "<reviewer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "excludedAuthors": ["cliponaut[bot]", "renovate[bot]", "dependabot[bot]", "micronaut-build"],
       "excludedLabels": ["type: merge-up"],
       "draftsOnly": true,
       "wakeGroup": "ai-review"
     },
     {
       "id": "ai-review-own",
       "event": "ci_completed",
       "agentId": "<reviewer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "excludedAuthors": ["micronaut-build"],
       "excludedLabels": ["type: merge-up"],
       "ownPullRequestsOnly": true
     },
     {
       "id": "approve-fork-ci",
       "event": "ci_approval_requested",
       "agentId": "<reviewer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "authorTrust": "external",
       "excludedAuthors": ["micronaut-build"]
     },
     {
       "id": "ask-reviewer",
       "event": "issue_comment",
       "agentId": "<reviewer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "pullRequestsOnly": true,
       "followUp": true,
       "excludedAuthors": ["cliponaut[bot]", "renovate[bot]", "dependabot[bot]", "micronaut-build"]
     },
     {
       "id": "ask-reviewer-inline",
       "event": "pull_request_review_comment",
       "agentId": "<reviewer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "pullRequestsOnly": true,
       "followUp": true,
       "excludedAuthors": ["cliponaut[bot]", "renovate[bot]", "dependabot[bot]", "micronaut-build"]
     },
     {
       "id": "security-review",
       "event": "pull_request",
       "agentId": "<security reviewer agent id>",
       "repositories": ["micronaut-projects/micronaut-core-security", "micronaut-projects/micronaut-data-security", "micronaut-projects/micronaut-security-cve", "micronaut-projects/micronaut-servlet-security"],
       "excludedAuthors": ["micronaut-build"],
       "excludedLabels": ["type: merge-up"]
     },
     {
       "id": "ask-security-reviewer",
       "event": "issue_comment",
       "agentId": "<security reviewer agent id>",
       "repositories": ["micronaut-projects/micronaut-core-security", "micronaut-projects/micronaut-data-security", "micronaut-projects/micronaut-security-cve", "micronaut-projects/micronaut-servlet-security"],
       "pullRequestsOnly": true,
       "followUp": true,
       "excludedAuthors": ["cliponaut[bot]", "renovate[bot]", "dependabot[bot]", "micronaut-build"]
     },
     {
       "id": "ask-security-reviewer-inline",
       "event": "pull_request_review_comment",
       "agentId": "<security reviewer agent id>",
       "repositories": ["micronaut-projects/micronaut-core-security", "micronaut-projects/micronaut-data-security", "micronaut-projects/micronaut-security-cve", "micronaut-projects/micronaut-servlet-security"],
       "pullRequestsOnly": true,
       "followUp": true,
       "excludedAuthors": ["cliponaut[bot]", "renovate[bot]", "dependabot[bot]", "micronaut-build"]
     },
     {
       "id": "triage-maintainer-issue",
       "event": "issues",
       "agentId": "<qa engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "authorTrust": "maintainer",
       "addLabels": ["status: in progress"],
       "handoffLabels": ["type: bug", "type: regression", "type: docs", "type: dependency-upgrade", "type: task", "type: question"],
       "excludedLabels": ["status: awaiting feedback", "status: awaiting validation", "status: validated", "status: in progress"],
       "backlogPerDay": 3
     },
     {
       "id": "triage-acknowledged-issue",
       "event": "issues",
       "agentId": "<qa engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "authorTrust": "external",
       "addLabels": ["status: in progress"],
       "handoffLabels": ["status: acknowledged"],
       "excludedLabels": ["status: awaiting feedback", "status: awaiting validation", "status: validated", "status: in progress"],
       "backlogPerDay": 2
     },
     {
       "id": "triage-feedback",
       "event": "issue_comment",
       "agentId": "<qa engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "requireMention": false,
       "requiredLabels": ["status: awaiting feedback"],
       "maxWakesPerExternalAuthorPerDay": 5
     },
     {
       "id": "follow-up-triage",
       "event": "issue_comment",
       "agentId": "<qa engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "issuesOnly": true,
       "followUp": true,
       "excludedLabels": ["status: validated", "status: awaiting feedback"],
       "excludedAuthors": ["renovate[bot]", "dependabot[bot]", "micronaut-build"]
     },
     {
       "id": "follow-up-fix",
       "event": "issue_comment",
       "agentId": "<engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "issuesOnly": true,
       "followUp": true,
       "requiredLabels": ["status: validated"],
       "excludedAuthors": ["renovate[bot]", "dependabot[bot]", "micronaut-build"]
     },
     {
       "id": "fix-validated-issue",
       "event": "issues",
       "agentId": "<engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "addLabels": ["status: in progress"],
       "handoffLabels": ["status: validated"],
       "excludedLabels": ["status: in progress"],
       "backlogPerDay": 1
     },
     {
       "id": "fix-ci",
       "event": "ci_completed",
       "agentId": "<engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "ownPullRequestsOnly": true
     },
     {
       "id": "fix-review",
       "event": "pull_request_review",
       "agentId": "<engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "ownPullRequestsOnly": true,
       "requireMention": false
     },
     {
       "id": "fix-comment",
       "event": "issue_comment",
       "agentId": "<engineer agent id>",
       "skipPrivateRepositories": true,
       "repositories": ["micronaut-projects/*"],
       "ownPullRequestsOnly": true,
       "requireMention": false,
       "maxWakesPerExternalAuthorPerDay": 3
     }
   ]
   ```

   `ai-review-draft` and `wakeGroup` (plugin 0.49) give drafts their AI review on every push, without waiting for CI, which skips drafts. The review automation's `markReady` marks a draft ready once that review approves its head and it targets a release branch, which starts CI; the shared `wakeGroup` keeps `ai-review` from reviewing the same commit again when that CI finishes. A draft stacked on another pull request's branch stays a draft until it is retargeted. Pull requests opened ready still get CI first and the review after it.

   The Reviewer's comment routes leave the Engineer's pull requests to the Engineer, and `pullRequestsOnly` (plugin 0.41) keeps them off plain issues, where the Reviewer has nothing to do. `followUp` (plugin 0.41) lets maintainers talk to the agents without mentioning them: any comment from a person with write access on a pull request the Reviewer already reviewed, or an issue the QA Engineer or the Engineer already commented on, wakes that agent, which reads it as a maintainer's direction within its rules and writes nothing when the comment is not for it. A mention of the App still works on any item. `follow-up-triage` takes issues that are not validated (an issue awaiting feedback stays with `triage-feedback`), and `follow-up-fix` validated ones, such as an issue where the Engineer stopped to ask a maintainer which branch a fix belongs on. A review with inline comments, or a reply in a review thread, arrives as one `pull_request_review` event, so the Engineer needs no route for single review comments. Maintainers' issues need no `status: acknowledged`: the `type:` label starts triage, and only external issues wait for a maintainer's acknowledgement. `addLabels` (plugin 0.31) marks an issue `status: in progress` as soon as the plugin wakes the QA Engineer or the Engineer on it, so people see that Cliponaut is on it (GitHub Apps cannot be assignees); the QA Engineer removes it when its triage ends, and the Engineer keeps it while its pull request is open. `backlogPerDay` (plugin 0.25) feeds open items that predate the routes a few a day, newest first; the excluded `status:` labels keep issues that were already triaged out of it. The QA and Engineer routes cover every public repository of micronaut-projects; the pilot on micronaut-serialization ended on 2026-12-09. Subscribe the App to *Issues* and *Pull request review* events too. Every route but the Security Reviewer's sets `skipPrivateRepositories`: the review and triage scripts and the build sandbox read repositories through anonymous public clones, so they cannot work on private ones. The Security Reviewer's routes list its four private repositories by name, and the plugin config lists the same four in `githubReadTokenRepositoriesByCompanyId` (`{ "<company id>": ["micronaut-projects/micronaut-core-security", ...] }`), so the plugin mirrors them; no other repository is mirrored. `approve-fork-ci` wakes the Reviewer when a first-time contributor's fork CI waits for approval: it approves the runs when the plugin's fixed gate and its own reading of the diff find nothing that could do harm in CI, and otherwise asks the code owners in one comment.

5. Give each agent a tool-access grant for the plugin tools listed for it in `skills/paperclip-plugin-tools/SKILL.md`, and nothing else. Bind the Security Reviewer's `CLAUDE_CODE_OAUTH_TOKEN` to the same company secret as the Engineer's (`CLAUDE_ENGINEER_OAUTH_TOKEN`); like the Engineer's, the binding is part of the adapter config, so set it again after every import.
6. Mirror the labels into GitHub's issue Type and Status (plugin 0.33) with `githubIssueFieldsByCompanyId`. The labels stay what routes, release notes and agents read; the fields let people filter and plan in GitHub's own views, and no agent spends a run on them:

   ```json
   {
     "repositories": ["micronaut-projects/*"],
     "typeByLabel": {
       "type: bug": "Bug", "type: regression": "Bug",
       "type: enhancement": "Feature", "type: improvement": "Feature", "type: breaking": "Feature",
       "type: docs": "Task", "type: task": "Task", "type: dependency-upgrade": "Task"
     },
     "statusByLabel": [
       { "label": "status: in progress", "status": "In progress" },
       { "label": "status: pr submitted", "status": "In review" },
       { "label": "status: awaiting feedback", "status": "Backlog" },
       { "label": "status: awaiting third-party", "status": "Backlog" },
       { "label": "status: next major version", "status": "Backlog" },
       { "label": "status: validated", "status": "Todo" },
       { "label": "status: awaiting validation", "status": "Todo" },
       { "label": "status: acknowledged", "status": "Todo" }
     ],
     "defaultStatus": "Backlog",
     "pullRequestStatus": "In review"
   }
   ```

   An open pull request that closes the issue moves it to In review; closed issues keep the Done, Not planned or Duplicate status GitHub gives them from the close reason. `type: question` has no Type: questions are answered and closed, not planned.
6. Install the build sandbox runner (see [Build sandbox runner](#build-sandbox-runner)) and configure it in the plugin config (`sandboxRunnerUrls` and `sandboxRunnerTokenRefs`, plugin 0.24 or newer).
7. Run `git init -q` in each agent's home (`<instance>/workspaces/<agent id>`) as the Paperclip user. Otherwise Codex's sandbox leaves an empty `.git` placeholder there, and Paperclip refuses to start later runs in that folder (`workspace_git_source_unproven`), such as its follow-up runs and the plugin's retries.

## Build sandbox runner

`sandbox-runner/` holds the service behind the plugin's `run_in_sandbox` and `get_sandbox_run` tools. It runs on the Paperclip host and builds one commit of a `micronaut-projects` repository in a fresh [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) microVM, so the agents never build or run repository code on the host:

- `POST /runs` takes `repository`, `ref` (a full commit SHA), up to 8 Gradle `tasks` and up to 8 `--tests` filters, and answers `202` with a `runId`. Nothing that starts with `-` is accepted. `GET /runs/<id>?wait=<seconds>` waits up to 240 seconds and returns `status` (`queued`, `running`, `passed`, `failed`, `error` or `timeout`; `error` also when Gradle never got to run the build, for example a failed wrapper download), `exitCode`, `durationSec`, up to 50 `failedTests` and the last 300 lines of the log. Both need the Bearer token. Results are kept 24 hours.
- The source is fetched on the host from a blobless mirror, archived with `git archive` and streamed into the sandbox, which then runs `./gradlew <tasks> [--tests <filter>]... --no-daemon --console=plain`. One run at a time, at most 5 queued (`429` beyond that), 45 minutes at most, and the sandbox is removed after every run.
- The sandbox network is deny-all except Maven Central, the Gradle plugin portal and the Gradle distribution hosts. GitHub is not reachable from inside. services.gradle.org redirects distribution downloads to GitHub release assets, so the runner downloads the Gradle distribution named in the commit's `gradle-wrapper.properties` on the host (official `services.gradle.org` URLs only), checks it against the wrapper's `distributionSha256Sum` or Gradle's published checksum, caches it, and streams it into the sandbox for the wrapper to install from. File sharing, the SSH agent, the browser, the clipboard and telemetry are off.
- The service runs as the unprivileged `sandbox-runner` user (group `kvm` only), with its own sbx daemon, policy and template, and listens only on the gateway address of the Paperclip server's docker network. One ufw rule lets that network reach it.

Install it on an Ubuntu host with sbx, Docker, ufw, Python 3.12 and git:

```bash
cd sandbox-runner
sudo ./install.sh <docker network of the Paperclip server container>
sudo -u sandbox-runner -H sbx login                        # Docker sign-in for sbx, interactive
sudo -u sandbox-runner -H /opt/sandbox-runner/setup-sbx.sh # settings, network policy, template
sudo systemctl enable --now sandbox-runner
```

`install.sh` prints the runner URL for `sandboxRunnerUrls`. Store the token as the `SANDBOX_RUNNER_TOKEN` company secret with `sudo PAPERCLIP_BOARD_KEY_FILE=<file> python3 store-secret.py <company id>`, which never prints it, and point `sandboxRunnerTokenRefs` at that secret. Write both settings the way the plugin's settings page does (`POST /api/plugins/<plugin id>/config` with the full config), so Paperclip binds the secret to the plugin.

The template `micronaut-repro:jdk25` holds Temurin JDK 25 in `/opt/jdk` and a Gradle cache warmed by micronaut-serialization's `compileTestJava`. Rebuild it after a Gradle or JDK upgrade by running `setup-sbx.sh` again as the runner user (about 7 minutes); it allows the JDK download and the warm-up clone for the build sandbox only. Its log is `/var/lib/sandbox-runner/setup-sbx.log`, and each run is one JSON line in `journalctl -u sandbox-runner`.

## Updating

Every merge to `main` releases the next patch (set `nextVersion` in `package.json` for a new minor or major). On Cliponaut, a systemd timer installs new releases of this package and of the paperclip-github-plugin by itself.

### Automatic deploys

`autodeploy/` holds the timer. Every 15 minutes `autodeploy.py`, running as `ubuntu` on the Paperclip host, compares the plugin version Paperclip runs with npm's `latest` (once it is 10 minutes old) and the company version it last installed with this repository's latest GitHub release. When either is newer it:

1. Waits until no agent run is running (up to 40 minutes, otherwise it tries again on the next tick), so no run loses a tool call midway. Queued runs don't block it.
2. Backs up what it changes to `~/backups/autodeploy/`: the plugin record and its company config, or every agent with its `AGENTS.md`.
3. Plugin: `POST /api/plugins/<id>/upgrade`, then checks that the plugin is `ready` and healthy on the new version.
4. Company: previews the import and stops unless it only updates existing agents and reports no errors (a new agent needs grants, routes and secrets wired by hand). Then imports with `replace`, and does the fix-ups below for every agent. Then it checks all of them.
5. On any failure it rolls back: the plugin to the previous version, or the company to the previous release with every agent's adapter config, runtime config and `AGENTS.md` put back from the backup. A version that failed twice is skipped until a newer one is released.

Install or update it from a checkout on the host:

```bash
cd autodeploy
sudo ./install.sh <company version that is live now>
sudo -u ubuntu python3 /opt/cliponaut-autodeploy/autodeploy.py --config /etc/cliponaut-autodeploy.json --status
journalctl -u cliponaut-autodeploy --since today
```

`--dry-run` reports what would be installed and previews a company import without applying it. The settings are in `/etc/cliponaut-autodeploy.json` (see `example.json`); `deployPlugin` or `deployCompany` set to `false` pauses one of them. The state (live company version and failed attempts) is in `~/.local/state/cliponaut-autodeploy/state.json`.

### Importing by hand

The package is the source of truth; no plugin syncs it. To apply a release yourself, use Paperclip's board import API. The CLI's `company import --target existing --collision replace` does not work for this: it uses the safe import route, which refuses `replace` for an existing company (HTTP 403).

Preview first, with a board API key of an instance admin. Run it on the Paperclip host against the local port (`PAPERCLIP_URL=http://127.0.0.1:3200` on Cliponaut): Cloudflare in front of the public URL blocks most non-browser clients.

```bash
curl -sS -X POST "$PAPERCLIP_URL/api/companies/import/preview" \
  -H "Authorization: Bearer $PAPERCLIP_BOARD_KEY" -H 'Content-Type: application/json' \
  -d '{"source":{"type":"github","url":"https://github.com/micronaut-projects/micronaut-agent-company/tree/v<version>"},
       "target":{"mode":"existing_company","companyId":"<company id>"},
       "include":{"company":true,"agents":true,"skills":true},
       "agents":"all","collisionStrategy":"replace"}'
```

Check that the preview only updates the agents and skills you expect, then send the same body to `/api/companies/import`.

Then fix up each updated agent (`autodeploy.py` does this); Paperclip gets these wrong on an import into an existing company:

- It clears the managed-instructions fields of the agent's adapter config (`instructionsBundleMode` `managed`, `instructionsEntryFile` `AGENTS.md`, `instructionsRootPath`, `instructionsFilePath`). Note them before the import and set them back afterwards.
- It does not replace an `AGENTS.md` that already exists. Write the package's `agents/<agent>/AGENTS.md`, without its frontmatter, through Paperclip's revision API: `PUT /api/agents/<agent id>/instructions-bundle/file` with the bundle's current revision as `baseRevisionId`.
- It can drop the agent's `env` (the Claude agents' `CLAUDE_CODE_OAUTH_TOKEN` secret binding) and keys the package doesn't set; put them back as they were.

Check the agent's instructions in the Paperclip UI afterwards: an agent left on the old `AGENTS.md` keeps the previous release's behaviour.

`replace` updates agents and skills with the same name in place, so the Reviewer keeps its agent id and the event routes keep working. It also overwrites edits made to them in the Paperclip UI, including a model changed there. Renaming an agent creates a new one: update the event routes to its new id and remove the old agent by hand.

## Development

```bash
npm ci
npm test
```

`npm run test:unit` runs the policy tests and the script tests, and `npm run test:runner` the sandbox runner's tests (Python 3). `node scripts/verify-paperclip-import.mjs` imports the package into a throwaway Paperclip instance and checks the export round trip; it needs Node 24.11 or newer.
