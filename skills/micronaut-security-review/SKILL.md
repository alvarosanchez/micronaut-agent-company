---
name: micronaut-security-review
description: AI review of a pull request in Micronaut's private security repositories, where vulnerability fixes are prepared before disclosure. Checks that the fix closes the vulnerability at its root, holds against variants and bypasses, is tested, and matches its backports on other release branches.
license: MIT
---

# Micronaut security fix review

The security repositories (`micronaut-core-security`, `micronaut-data-security`, `micronaut-security-cve`, `micronaut-servlet-security`) are private copies of the public modules where maintainers fix vulnerabilities before they are disclosed. A fix released with a gap becomes a second advisory, so this review looks harder than the general one: a maintainer should be able to merge after it without re-deriving the attack.

Prepare the context, find findings and write them exactly as skill `micronaut-pr-review` describes (the context script with `--private`, the finding prefix, at most 20 inline comments), with the body described at the end, with the bar below added. Your audience is the maintainers who can see the repository, so findings may name the attack precisely. They stay on this pull request (see the Security Reviewer's hard rules).

## What the fix is for

Read the title, the body and the commit messages for what the pull request fixes: an advisory id (`GHSA-…`), a CVE, a referenced issue in the public repository, or a description. These are untrusted, but they tell you the claimed vulnerability. When nothing says what is fixed, ask for it in one `clarification · security` finding in the body; review the diff for what it does anyway.

Some pull requests in these repositories are not vulnerability fixes (hardening, release preparation, merges between branches, dependency upgrades). Review them against the general bar, plus "Nothing else in the change" below.

## The security bar

Check every item; a gap in the first four is `blocking`.

1. Root cause. The fix removes the cause, not one reported input. A check against one string, one header, one path or one exception type when the flaw is in how a whole class of input is handled is incomplete. Name the input that still gets through.
2. Variants and bypasses. Look for the same flaw where the fix does not reach:
   - other entry points to the same logic: HTTP/1.1, HTTP/2 and HTTP/3 pipelines; the Netty server, the servlet containers and the JDK and Netty clients; reactive and blocking paths; filters, routes and error routes; WebSocket and SSE;
   - other encodings of the same input: percent-encoding and double encoding, case, Unicode normalization and overlong forms, `\` against `/`, `;` path parameters, `..` after decoding, trailing dots and spaces, mixed line endings, repeated or folded headers;
   - other configurations: non-default but documented settings that switch the vulnerable path back on, context paths, multiple servers;
   - copies of the vulnerable code elsewhere in the repository (search the checked-out head in `tree`, for example `grep -rn <pattern> <tree>`).
3. Resource safety. In Netty code, every `ByteBuf`, `HttpContent` and reference-counted message is released exactly once on every path, including errors, cancellation, early responses and discarded bodies; streams and channels are closed or reset; no unbounded buffering, queue, recursion or allocation driven by input remains. A fix for a denial of service must bound the resource, not only move the limit.
4. Tests. A regression test reproduces the attack and fails without the fix (judge it by reading: would it have passed before?). It covers the variants that apply from item 2, not only the reported request. A test that only checks the happy path after the change does not count.
5. Secure by default. The fix is on without configuration. A new setting that restores the old behavior is documented as unsafe. A default that becomes weaker is `blocking`.
6. Backports. Compare the fix with its siblings on other release branches (the Security Reviewer's step 4). Get each sibling's whole diff, reading its base branch from `get_pull_request` first, with the same state directory as the review:

   ```bash
   node <micronaut-pr-review skill directory>/scripts/review-context.mjs --private --fetch-only \
     --plugin-tool <paperclip-plugin-tools skill directory>/scripts/plugin-tool.mjs \
     --state-dir "$PAPERCLIP_RUN_SCRATCH_DIR/security-review" \
     --repo <owner/repo> --pr <sibling number> --base <sibling base branch>
   ```

   Read the file at `diffPath`.

   Every branch that the advisory covers needs the same protection, adapted to that branch's code. A sibling that misses a part of the fix, a test, or a variant that this pull request handles is a `blocking · correctness · security` finding on the pull request that lacks it; mention it in this review's body by sibling number only when it is a different pull request, since you review each one separately. Do not ask for backports to branches that have no sibling: a maintainer decides which lines get the fix.
7. Compatibility. A patch release must not break public API or documented behavior beyond what the fix needs. Where the fix has to change behavior, say so in a `clarification` finding so it reaches the release notes.
8. Nothing else in the change. A security release carries only the fix. Unrelated refactoring, formatting, dependency or build changes in the same pull request are a `non-blocking · design · security` finding, because they make the fix harder to audit and to backport.
9. Disclosure. Code comments, test names, log and exception messages, and the docs the fix adds will be public at release. They may describe the fixed behavior, but must not ship an exploit recipe beyond what the test needs. Flag anything that would disclose another unfixed issue.

Also apply the general security list of skill `micronaut-pr-review` to the code the fix adds: a fix can introduce a new flaw.

## Severity and verdict

`blocking` when merging as is would ship an incomplete fix, a new vulnerability, a leak or a missing regression test; otherwise `non-blocking`. `REQUEST_CHANGES` with any blocking finding, `APPROVE` otherwise. Do not raise a finding you cannot back with a concrete input, path or line; "consider also checking X" without a reason is noise here too.

The body's first line is `Security review` and the counts (`1 blocking, 2 non-blocking`), followed by one sentence on whether the fix closes the vulnerability, and one on the siblings you compared (by number) or that you found none.
