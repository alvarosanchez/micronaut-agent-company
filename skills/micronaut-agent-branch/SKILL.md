---
name: micronaut-agent-branch
description: Work on a cliponaut/* branch of a Micronaut repository without a token. A script checks the branch out from the public repository and turns local changes into push_branch_files parameters; the build sandbox runs the tests on what was pushed.
license: MIT
---

# Agent branches

Agents change code only on branches under `cliponaut/`: one branch per issue, `cliponaut/issue-<issue>`, from the fix branch: the QA Engineer commits the failing reproduction test there, and the Engineer adds the fix on top and opens its pull request from the same branch. The GitHub plugin commits them as the Cliponaut App with `push_branch_files`; nothing on this host has a token or a push URL, and nothing here builds or runs the repository's code.

## Check out

```bash
node <skill-directory>/scripts/agent-branch.mjs checkout --repo <owner/repo> --branch cliponaut/issue-123 --base <fix branch> --dir "$PAPERCLIP_RUN_SCRATCH_DIR/wt"
```

A blobless clone of the public repository at the branch's head, or at the head of `--base` when the branch does not exist yet. The directory must be new. It prints `exists`, `headSha` and `baseSha`. Read and edit files there with your usual tools. Do not run `./gradlew`, tests or any script of the repository on this host: they run in the build sandbox.

## Push

```bash
node <skill-directory>/scripts/agent-branch.mjs files --repo <owner/repo> --branch cliponaut/issue-123 --dir "$PAPERCLIP_RUN_SCRATCH_DIR/wt" \
  --message "<commit message>" --out "$PAPERCLIP_RUN_SCRATCH_DIR/push.json"
node <plugin-tools>/scripts/plugin-tool.mjs call paperclip-github-plugin:push_branch_files --params-file "$PAPERCLIP_RUN_SCRATCH_DIR/push.json"
node <skill-directory>/scripts/agent-branch.mjs pushed --dir "$PAPERCLIP_RUN_SCRATCH_DIR/wt" --commit <commitSha from the push>
```

`files` writes every change since the checkout (or since the last `pushed`) as the tool's parameters, with `expectedHeadSha` when the branch exists and `baseBranch` when it is new. It refuses binary files, files over 1 MiB, more than 50 files and anything under `.github/workflows/` or `.github/actions/`. If the push fails because the branch moved, check out again into a new directory and redo the change; never push over someone else's commit.

## Merge the base

When a pull request conflicts with its base, or a maintainer asks to bring it up to date, merge the base in; never rebase, since the branch moves only forward. From a fresh checkout of the branch:

```bash
node <skill-directory>/scripts/agent-branch.mjs merge --repo <owner/repo> --branch cliponaut/issue-123 --base <pull request base> --dir "$PAPERCLIP_RUN_SCRATCH_DIR/wt"
```

It merges without committing and prints the `conflicted` files. Edit each one to keep both sides' intent and remove every conflict marker. Then `files` and `push_branch_files` as above, with message `Merge branch '<base>' into cliponaut/issue-123`: the parameters carry `mergeBranch`, and the plugin makes the merge commit from the base's tree plus every file your branch changes against it. `files` refuses a file that still has conflict markers, and the plugin refuses a push that leaves out one of the branch's changes.

Commit messages are one line in the imperative, such as `Deserialize records with compact constructors`, with no issue reference (`Fixes #N` goes in the pull request description only).

## Test in the build sandbox

```bash
node <plugin-tools>/scripts/plugin-tool.mjs call paperclip-github-plugin:run_in_sandbox \
  --params '{"repository":"<owner/repo>","ref":"cliponaut/issue-123","tasks":[":<module>:test"],"tests":["<fully qualified test class>"]}'
```

The sandbox runs the branch's pushed head in a fresh machine with no access to anything but Maven repositories, and answers with `status` (`passed`, `failed`, `error`, `timeout`), `failedTests` and `logTail`. If it is still `queued` or `running` after the wait, call `get_sandbox_run` with the `runId`. A full module test run takes 10 minutes or more, so run one test class first and the module's tests once at the end. `error` or `timeout`, or a log that stops before the tests ran (a download, network or certificate failure), is an infrastructure problem, not a test result: never draw a conclusion from it. Hand the issue back with `retry_later` as your skill says, and stop.

Pick the module from the path of the code (`<module>/src/...` → `:<module>:test`, or `:micronaut-<module>:test` when the project names it so; the root `settings.gradle` lists them).

## One-off: micronaut-build bump

Only when a board task asks for it. Álvaro decided on 2026-11-30 to move every public 8.x repository to the current micronaut-build release, one pull request per repository, opened as the App. The script decides; do not read the repositories. Run it as shipped, never a copy you changed:

```bash
node <skill-directory>/scripts/build-bump.mjs --version <version> --repos micronaut-projects/<name>[,...]
```

Pass the version and the repositories the task names, at most 40. It also removes `<module name="JavadocStyle"/>` from `config/checkstyle/checkstyle.xml` when it is there, since Checkstyle 13.11 dropped that check. It skips repositories that already have the branch `cliponaut/micronaut-build-<version>`, are on that version or later, or are on a micronaut-build older than 8. It reads public GitHub anonymously, two API requests per repository, so a list of more than 25 can hit the hourly limit: those show as failed, and running the same command an hour later continues. Finish with the summary line `micronaut-build bump: opened <n>, skipped <n>, failed <n>`. Following up on the pull requests is not part of this task.
