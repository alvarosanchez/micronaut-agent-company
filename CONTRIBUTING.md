# Contributing

This repository is an importable Paperclip Agent Company package for event-driven Micronaut maintenance: agents wake from GitHub App events through the paperclip-github-plugin and act on GitHub, with no Paperclip issues backing the work. Treat it as source-package defaults for future imports/syncs, not as a live Paperclip instance.

## What this repo owns

Package-owned, portable defaults live in:

- `COMPANY.md` — Agent Company manifest and top-level operating model.
- `.paperclip.yaml` — Paperclip import/export extension defaults: agents, adapter config and runtime defaults.
- `agents/` — package agent instruction files and frontmatter.
- `skills/` — company-local portable skills and their deterministic scripts.
- `README.md` — public package/operator documentation.
- `scripts/` — tests, the import verifier and release helpers.

Keep changes portable across Paperclip installations. Machine-local paths, tokens, live service names, one-off checkout paths, and production-only operational facts generally do not belong in this package unless they are documented as deployment-provided interfaces.

## Live deployment vs package source

Do not repair a live Paperclip company by only editing DB rows, generated imported files, or live profile drift when the durable owner is this package. If a runtime behavior should survive Agent Companies reimport/sync, update the package source and tests here.

Deployment-specific wiring belongs outside the portable package. For example, `.paperclip.yaml` names only the built-in adapter type, model, effort, engine, and timeouts, while the deployment provides the Claude Code and Codex CLIs plus their subscription credentials (`CLAUDE_CODE_OAUTH_TOKEN` or the server user's `~/.claude/.credentials.json`; `~/.codex/auth.json`) and any optional MCP servers such as CodeGraph.

Before adding adapter config fields, verify that Paperclip import and export round-trip them. If a field is stripped during export, do not rely on it for durable sync behavior.

## Version and release handling

Do not manually bump package or company versions in normal pull requests. In particular, do not edit `COMPANY.md`, `package.json`, or `package-lock.json` just to advance the release version. Version updates are handled automatically by the release workflow after PRs merge to `main`.

Only change release-version fields when a human explicitly asks for a release-policy change, such as changing the next automatic major/minor target.

## Editing guidelines

- Make the smallest package-owned diff that fixes the durable behavior.
- Keep source defaults reimport-safe: imported company instances may have local overlays or live runtime settings that are intentionally outside this repo.
- Prefer updating tests when changing instructions, adapter config, routines, skills, roles, icons, catalog grants, runtime defaults, or release behavior.
- Keep catalog skill grants as keys/references; do not vendor upstream Paperclip Skills Store bodies into this repo.
- Do not store secrets, live tokens, private local paths, or machine-specific credentials.
- Do not use this repo as a place to store benchmark artifacts, generated reports, or temporary evaluation outputs unless a human explicitly asks for a tracked artifact.

## Validation commands

For normal changes, run:

```bash
npm test
git diff --check
```

`npm run test:unit` runs the policy and script tests. `node scripts/verify-paperclip-import.mjs` boots an isolated Paperclip instance, imports the package through the Paperclip API, checks the created agents and skills, exports the company and verifies the round trip; `paperclipai@2026.916.0` requires Node >= 24.11, so it only runs under Node 24.

## Git and PR hygiene

- Work on a topic branch based on current `origin/main`.
- Inspect `git status --short` and `git diff --stat` before committing.
- Do not include unrelated local changes.
- If a PR receives Copilot or human review threads, address valid feedback with a commit, reply on the thread with the decision, and resolve the thread only after verifying the fix.
- After force-pushing, re-check CI and review threads before reporting completion.

## Runtime defaults to preserve

- Agents are woken by the GitHub plugin's event routes, never by Paperclip issues, routines or other agents. Do not add issue-driven workflow, routines, projects or a coordinator agent.
- Every GitHub write goes through the plugin tools (`skills/paperclip-plugin-tools`), which act as the Cliponaut GitHub App. Agents never use `gh` or a personal token.
- The Reviewer runs on `codex_local` with `gpt-6-astra` at high reasoning effort. Keep `.paperclip.yaml`, the `llmModel` literal in its instructions, README and tests in sync when changing this. Before changing the model, prove it with one real Reviewer run on Paperclip: Paperclip runs agents through its bundled `codex-acp`, whose Codex (0.160 in Paperclip 2026.1117) is older than the container's `codex` CLI, and the ChatGPT model catalog depends on that version: `gpt-6.2-astra` and `gpt-6.2-sol` pass `codex exec` but fail in Paperclip with `model_not_in_accessible_catalog`.
- Deterministic work (filtering, diff preparation, size budgets, tool payloads) belongs in scripts with tests, not in instructions.
- `scripts/company-policy.test.mjs` pins the hard rules: never approve, one review per commit, tier only raised, untrusted input, no Paperclip issues. Change the tests and the instructions together.
