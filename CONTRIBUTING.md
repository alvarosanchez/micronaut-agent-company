# Contributing

This repository is an importable Paperclip Agent Company package for event-driven Micronaut maintenance: agents wake from GitHub App events through the paperclip-github-plugin and act on GitHub, with each wake running on a hidden Paperclip wake issue that the plugin manages. Treat it as source-package defaults for future imports/syncs, not as a live Paperclip instance.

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

- Agents are woken by the GitHub plugin's event routes (which run each wake on a hidden wake issue), never by issues people create, routines or other agents. Do not add issue-driven workflow, routines, projects or a coordinator agent.
- Every GitHub write goes through the plugin tools (`skills/paperclip-plugin-tools`), which act as the Cliponaut GitHub App. Agents never use `gh` or a personal token.
- The Reviewer runs on `codex_local` with the `cli` engine (the container's `codex`, 0.169 or newer), `gpt-6.2-astra` at high reasoning effort, and the approvals bypass off. Keep `.paperclip.yaml`, the `llmModel` literal in its instructions, README and tests in sync when changing this. Paperclip's built-in ACP engine bundles Codex 0.160, which cannot use the 6.2 models with a ChatGPT login. The workspace's managed Codex policy forbids the bypass, so commands run in Codex's own `workspace-write` sandbox (the adapter adds `sandbox_mode` and network access itself; `extraArgs` only adds the review cache as a writable root). That sandbox needs bubblewrap to create namespaces inside the Paperclip container, which takes a seccomp and AppArmor profile on the host (see README). Prove any model or engine change with one real Reviewer run on Paperclip, not with `codex exec`.
- The Engineer runs on `claude_local` with the `cli` engine (the container's `claude`), `claude-opus-5-5` at medium effort, on the Micronaut OSS Claude subscription, so implementation and review run on different models. It skips Claude's permission prompts only inside Paperclip's Bubblewrap workspace sandbox (`filesystemScope: workspace`, with the review cache writable), never on the open container. Connect the subscription with Paperclip's Claude subscription login (setup token) and give it to the Engineer only; the token never goes in this package. Prove a change with one real Engineer run on Paperclip.
- Deterministic work (filtering, diff preparation, size budgets, tool payloads) belongs in scripts with tests, not in instructions.
- `scripts/company-policy.test.mjs` pins the hard rules: approve only a reviewed commit with nothing blocking, one review per commit, tier only raised, untrusted input, only the wake issue closed with `finish`. Change the tests and the instructions together.
