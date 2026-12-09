import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  classifyTarget,
  latestRelease,
  classifyPath,
  fetchPullRequest,
  fetchOwnReviewState,
  privateMirrorGitEnvironment,
  syncPrivateMirror,
  markReviewed,
  parseArgs,
  prepareReviewContext,
  reviewStateFromOwnReviews,
  splitDiff,
} from "../skills/micronaut-pr-review/scripts/review-context.mjs";

function sh(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
}

function write(dir, file, content) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
}

/** A local "GitHub": a bare origin with a base branch and refs/pull/7/head. */
function createOrigin() {
  const root = mkdtempSync(path.join(os.tmpdir(), "review-context-"));
  const work = path.join(root, "work");
  const origin = path.join(root, "origin.git");
  mkdirSync(work);
  sh(work, "init", "--quiet", "-b", "4.9.x");
  write(work, "src/main/java/io/micronaut/Foo.java", "class Foo {}\n");
  write(work, "AGENTS.md", "# Repo rules\nNo wildcard imports.\n");
  sh(work, "add", ".");
  sh(work, "commit", "--quiet", "-m", "base");
  sh(root, "init", "--quiet", "--bare", origin);
  sh(work, "remote", "add", "origin", origin);
  sh(work, "push", "--quiet", "origin", "4.9.x");
  sh(work, "checkout", "--quiet", "-b", "fix");
  const pushPr = () => sh(work, "push", "--quiet", "--force", "origin", "HEAD:refs/pull/7/head");
  const commit = (files, message) => {
    for (const [file, content] of Object.entries(files)) write(work, file, content);
    sh(work, "add", ".");
    sh(work, "commit", "--quiet", "-m", message);
    pushPr();
    return sh(work, "rev-parse", "HEAD");
  };
  return { root, work, origin, commit };
}

function optionsFor(fixture, extra = []) {
  return parseArgs([
    "--repo", "micronaut-projects/micronaut-core", "--pr", "7", "--base", "4.9.x",
    "--state-dir", path.join(fixture.root, "state"), "--remote-url", fixture.origin, ...extra,
  ]);
}

test("classifyPath sorts changed files into review areas", () => {
  assert.equal(classifyPath("inject/src/main/java/io/micronaut/A.java"), "main");
  assert.equal(classifyPath("http/src/test/groovy/io/micronaut/ASpec.groovy"), "tests");
  assert.equal(classifyPath("test-suite-kotlin/src/main/kotlin/A.kt"), "tests");
  assert.equal(classifyPath("src/main/docs/guide/index.adoc"), "docs");
  assert.equal(classifyPath("gradle/libs.versions.toml"), "build");
  assert.equal(classifyPath("http/build.gradle.kts"), "build");
  assert.equal(classifyPath(".github/workflows/gradle.yml"), "ci");
  assert.equal(classifyPath("gradle/wrapper/gradle-wrapper.jar"), "generated");
  assert.equal(classifyPath("docs/package-lock.json"), "generated");
});

test("parseArgs validates input and refuses option injection", () => {
  assert.throws(() => parseArgs(["--repo", "core", "--pr", "1", "--base", "main"]), /owner\/repo/);
  assert.throws(() => parseArgs(["--repo", "a/b", "--pr", "x", "--base", "main"]), /pull request number/);
  assert.throws(() => parseArgs(["--repo", "a/b", "--pr", "1", "--base", "main..x"]), /base branch/);
  assert.throws(() => parseArgs(["--repo", "a/b", "--pr", "1", "--base", "main", "--head", "--full"]), /needs a value/);
  assert.throws(() => parseArgs(["--mark-reviewed", "--repo", "a/b", "--pr", "1", "--head", "abc1234"]), /40-character/);
});

test("prepares the full diff first, then only the change since the last review", async () => {
  const fixture = createOrigin();
  const first = fixture.commit({
    "src/main/java/io/micronaut/Foo.java": "class Foo { int x; }\n",
    "src/test/java/io/micronaut/FooTest.java": "class FooTest {}\n",
    "gradle/verification-metadata.xml": "<x/>\n",
  }, "first");

  const full = await prepareReviewContext(optionsFor(fixture, ["--head", first.slice(0, 12)]));
  assert.equal(full.status, "ready");
  assert.equal(full.mode, "full");
  assert.equal(full.head, first);
  assert.deepEqual(full.files.map((file) => [file.path, file.area]), [
    ["gradle/verification-metadata.xml", "generated"],
    ["src/main/java/io/micronaut/Foo.java", "main"],
    ["src/test/java/io/micronaut/FooTest.java", "tests"],
  ]);
  const diff = await readFile(full.diffPath, "utf8");
  assert.match(diff, /int x;/);
  assert.doesNotMatch(diff, /verification-metadata/, "generated files stay out of the diff");
  assert.match(await readFile(full.agentsMdPath, "utf8"), /No wildcard imports/);
  assert.equal(full.diffParts, undefined, "a small diff is one part");

  await markReviewed(parseArgs([
    "--mark-reviewed", "--repo", "micronaut-projects/micronaut-core", "--pr", "7", "--head", first,
    "--state-dir", path.join(fixture.root, "state"),
  ]));
  assert.equal((await prepareReviewContext(optionsFor(fixture))).status, "already_reviewed");

  const second = fixture.commit({ "src/main/java/io/micronaut/Bar.java": "class Bar {}\n" }, "second");
  assert.equal((await prepareReviewContext(optionsFor(fixture, ["--head", first]))).status, "stale");

  const incremental = await prepareReviewContext(optionsFor(fixture, ["--head", second]));
  assert.equal(incremental.mode, "incremental");
  assert.equal(incremental.from, first);
  assert.deepEqual(incremental.files.map((file) => file.path), ["src/main/java/io/micronaut/Bar.java"]);

  const forced = await prepareReviewContext(optionsFor(fixture, ["--full", "--part-chars", "1000"]));
  assert.equal(forced.mode, "full");
  assert.equal(forced.files.length, 4);
  assert.equal(forced.overBudget, undefined, "no pull request is skipped for its size");
});

test("falls back to the full diff after a force push, and leaves a merged base branch out", async () => {
  const fixture = createOrigin();
  const first = fixture.commit({ "src/main/java/io/micronaut/Foo.java": "class Foo { int x; }\n" }, "first");
  const state = path.join(fixture.root, "state");
  const mark = (head) => markReviewed(parseArgs([
    "--mark-reviewed", "--repo", "micronaut-projects/micronaut-core", "--pr", "7", "--head", head, "--state-dir", state,
  ]));
  await mark(first);

  sh(fixture.work, "reset", "--quiet", "--hard", "4.9.x");
  fixture.commit({ "src/main/java/io/micronaut/Foo.java": "class Foo { long x; }\n" }, "rewritten");
  const forcePushed = await prepareReviewContext(optionsFor(fixture));
  assert.equal(forcePushed.mode, "full");
  assert.match(forcePushed.note, /force push/);

  await mark(forcePushed.head);
  sh(fixture.work, "checkout", "--quiet", "4.9.x");
  write(fixture.work, "README.md", "base change\n");
  sh(fixture.work, "add", ".");
  sh(fixture.work, "commit", "--quiet", "-m", "base moves");
  sh(fixture.work, "push", "--quiet", "origin", "4.9.x");
  sh(fixture.work, "checkout", "--quiet", "fix");
  sh(fixture.work, "merge", "--quiet", "--no-edit", "4.9.x");
  sh(fixture.work, "push", "--quiet", "--force", "origin", "HEAD:refs/pull/7/head");
  const merged = await prepareReviewContext(optionsFor(fixture));
  assert.equal(merged.status, "no_new_changes", "merging the base branch in brings nothing new to review");

  fixture.commit({ "src/main/java/io/micronaut/Bar.java": "class Bar {}\n" }, "after the merge");
  const afterMerge = await prepareReviewContext(optionsFor(fixture));
  assert.equal(afterMerge.mode, "incremental");
  assert.match(afterMerge.note, /base branch was merged in/);
  assert.deepEqual(afterMerge.files.map((file) => file.path), ["src/main/java/io/micronaut/Bar.java"], "neither the base branch's change nor reviewed code is reviewed again");
});

test("a base merge that shifts the pull request's own patch gets a fresh review instead of a skip", async () => {
  const fixture = createOrigin();
  const lines = Array.from({ length: 20 }, (_, index) => `  int f${index};`);
  const big = (body) => `class Big {\n${body.join("\n")}\n}\n`;
  sh(fixture.work, "checkout", "--quiet", "4.9.x");
  write(fixture.work, "src/main/java/io/micronaut/Big.java", big(lines));
  sh(fixture.work, "add", ".");
  sh(fixture.work, "commit", "--quiet", "-m", "base adds Big");
  sh(fixture.work, "push", "--quiet", "origin", "4.9.x");
  sh(fixture.work, "checkout", "--quiet", "fix");
  sh(fixture.work, "merge", "--quiet", "--no-edit", "4.9.x");
  const edited = lines.map((line, index) => (index === 15 ? "  long f15;" : line));
  const reviewed = fixture.commit({ "src/main/java/io/micronaut/Big.java": big(edited) }, "change f15");
  assert.equal((await prepareReviewContext(optionsFor(fixture))).status, "ready");
  await markReviewed(parseArgs([
    "--mark-reviewed", "--repo", "micronaut-projects/micronaut-core", "--pr", "7", "--head", reviewed,
    "--state-dir", path.join(fixture.root, "state"), "--conclusion", "success",
  ]));

  sh(fixture.work, "checkout", "--quiet", "4.9.x");
  write(fixture.work, "src/main/java/io/micronaut/Big.java", `// header\n${big(lines)}`);
  sh(fixture.work, "add", ".");
  sh(fixture.work, "commit", "--quiet", "-m", "base adds a header to Big");
  sh(fixture.work, "push", "--quiet", "origin", "4.9.x");
  sh(fixture.work, "checkout", "--quiet", "fix");
  sh(fixture.work, "merge", "--quiet", "--no-edit", "4.9.x");
  sh(fixture.work, "push", "--quiet", "--force", "origin", "HEAD:refs/pull/7/head");

  const shifted = await prepareReviewContext(optionsFor(fixture));
  assert.equal(shifted.status, "ready", "the policy would not carry the old review over, so the Reviewer must review again");
  assert.equal(shifted.mode, "full");
  assert.match(shifted.note, /changed this pull request's own patch/);
  assert.deepEqual(shifted.files.map((file) => file.path), ["src/main/java/io/micronaut/Big.java"]);
});

test("a pull request gets at most four reviews unless a maintainer asks for a fresh one", async () => {
  const fixture = createOrigin();
  const state = path.join(fixture.root, "state");
  const mark = (head, extra = []) => markReviewed(parseArgs([
    "--mark-reviewed", "--repo", "micronaut-projects/micronaut-core", "--pr", "7", "--head", head, "--state-dir", state, ...extra,
  ]));
  for (let index = 1; index <= 4; index += 1) {
    const head = fixture.commit({ [`src/main/java/io/micronaut/F${index}.java`]: `class F${index} {}\n` }, `commit ${index}`);
    assert.equal((await prepareReviewContext(optionsFor(fixture))).status, "ready");
    assert.equal((await mark(head, ["--conclusion", index === 4 ? "failure" : "success"])).reviews, index);
  }
  fixture.commit({ "src/main/java/io/micronaut/F5.java": "class F5 {}\n" }, "commit 5");
  const used = await prepareReviewContext(optionsFor(fixture));
  assert.equal(used.status, "budget_used");
  assert.equal(used.previousConclusion, "failure");
  assert.equal((await prepareReviewContext(optionsFor(fixture, ["--full"]))).status, "ready", "a mention still gets a fresh review");
  assert.throws(() => parseArgs(["--mark-reviewed", "--repo", "a/b", "--pr", "1", "--head", "a".repeat(40), "--conclusion", "maybe"]), /--conclusion/);
});

test("the base branch is classified by the release its projectVersion builds", () => {
  const latest = latestRelease("a\trefs/tags/v4.9.2\nb\trefs/tags/v4.10.0-M1\nc\trefs/tags/4.9.10\nd\trefs/tags/v3.0.0\n");
  assert.equal(latest.text, "4.9.10", "prereleases are not final, and versions compare numerically");
  assert.equal(classifyTarget("4.9.11-SNAPSHOT", latest).kind, "patch");
  assert.equal(classifyTarget("4.10.0-SNAPSHOT", latest).kind, "minor");
  assert.equal(classifyTarget("5.0.0-SNAPSHOT", latest).kind, "major");
  assert.equal(classifyTarget("4.8.3-SNAPSHOT", latest).kind, "other");
  assert.equal(classifyTarget("1.0.0-SNAPSHOT", undefined).kind, "unreleased");
  assert.ok(!classifyTarget("4.9.11-SNAPSHOT", latest).allowedTypes.includes("type: enhancement"));
  assert.ok(classifyTarget("4.10.0-SNAPSHOT", latest).allowedTypes.includes("type: enhancement"));
  assert.ok(!classifyTarget("4.10.0-SNAPSHOT", latest).allowedTypes.includes("type: breaking"));
  assert.ok(classifyTarget("5.0.0-SNAPSHOT", latest).allowedTypes.includes("type: breaking"));
});

test("a large diff is split between files into parts, and none is dropped", () => {
  const file = (name, size) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1 @@\n+${"x".repeat(size)}\n`;
  const diff = file("A.java", 600) + file("B.java", 600) + file("C.java", 2500) + file("D.java", 100);
  const parts = splitDiff(diff, 1500);
  assert.equal(parts.join(""), diff, "the parts hold the whole diff");
  assert.deepEqual(parts.map((part) => part.match(/^diff --git a\/(\S+)/gm).map((line) => line.slice(13))), [
    ["A.java", "B.java"],
    ["C.java"],
    ["D.java"],
  ]);
  assert.deepEqual(splitDiff("small", 1500), ["small"]);
  assert.deepEqual(splitDiff("", 1500), []);
});

test("private mode reads from the plugin's mirror, takes its state from the App's reviews and checks the head out", async () => {
  assert.deepEqual(privateMirrorGitEnvironment("/m/a.git"), { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "/m/a.git" });

  const calls = [];
  const answer = (payload) => async (...args) => { calls.push(args); return { stdout: JSON.stringify(payload) }; };
  const options = parseArgs(["--repo", "micronaut-projects/micronaut-core-security", "--pr", "1", "--base", "5.2.x", "--private", "--plugin-tool", "/x/plugin-tool.mjs"]);
  assert.equal(options.private, true);
  const states = [
    { status: "syncing", mirrorPath: "/m/a.git" },
    { status: "ready", mirrorPath: "/m/a.git", syncedAt: "2026-12-09T12:00:00Z" },
  ];
  const polled = async (...args) => { calls.push(args); return { stdout: JSON.stringify({ result: { content: "ok", data: states.shift() } }) }; };
  assert.equal(await syncPrivateMirror(options, polled), "/m/a.git", "it polls while the mirror is syncing");
  assert.deepEqual(calls[0][1], ["/x/plugin-tool.mjs", "call", "paperclip-github-plugin:sync_private_mirror", "--params", '{"repository":"micronaut-projects/micronaut-core-security","waitSeconds":20}']);
  assert.equal(calls.length, 2);
  await assert.rejects(
    syncPrivateMirror(options, answer({ result: { error: "Syncing failed", data: { status: "failed", error: "fatal: repository not found" } } })),
    /sync_private_mirror failed for micronaut-projects\/micronaut-core-security: fatal: repository not found/,
  );
  await assert.rejects(
    syncPrivateMirror(options, async () => { const error = new Error("exit 2"); error.stdout = JSON.stringify({ httpStatus: 200, result: { error: "not listed" } }); throw error; }),
    /sync_private_mirror failed for micronaut-projects\/micronaut-core-security: not listed/,
  );
  let clock = 0;
  await assert.rejects(
    syncPrivateMirror(options, answer({ result: { data: { status: "syncing" } } }), { timeoutMs: 60_000, now: () => (clock += 40_000) }),
    /still syncing after 1 minutes/,
  );

  assert.deepEqual(reviewStateFromOwnReviews([]), { head: undefined, reviews: 0 });
  assert.deepEqual(reviewStateFromOwnReviews([
    { state: "CHANGES_REQUESTED", commitId: "A".repeat(40) },
    { state: "APPROVED", commitId: "b".repeat(40) },
  ]), { head: "b".repeat(40), reviews: 2, conclusion: "success" });
  const state = await fetchOwnReviewState(options, answer({ result: { data: { pullRequest: { ownReviews: [{ state: "COMMENTED", commitId: "c".repeat(40) }] } } } }));
  assert.deepEqual(state, { head: "c".repeat(40), reviews: 1, conclusion: "neutral" });
  assert.deepEqual(JSON.parse(calls.at(-1)[1][4]), { repository: "micronaut-projects/micronaut-core-security", pullRequestNumber: 1 });

  const fixture = createOrigin();
  const first = fixture.commit({ "src/main/java/io/micronaut/Foo.java": "class Foo { int y; }\n" }, "fix");
  const privateOptions = (extra, reviewState) => ({ ...optionsFor(fixture, ["--private", ...extra]), privateMirror: fixture.origin, reviewState });
  const context = await prepareReviewContext(privateOptions(["--head", first], reviewStateFromOwnReviews([])));
  assert.equal(context.status, "ready");
  assert.equal(await readFile(path.join(context.tree, "src/main/java/io/micronaut/Foo.java"), "utf8"), "class Foo { int y; }\n", "the head is checked out for reading");
  assert.equal(readFileSync(path.join(context.mirror, "objects", "info", "alternates"), "utf8"), `${path.join(fixture.origin, "objects")}\n`, "objects are borrowed from the plugin's mirror");
  assert.doesNotMatch(sh(fixture.root, "--git-dir", context.mirror, "config", "--list"), /promisor|partialclonefilter/, "nothing is fetched lazily from GitHub");

  const second = fixture.commit({ "src/main/java/io/micronaut/Bar.java": "class Bar {}\n" }, "more");
  const fromGitHub = privateOptions([], reviewStateFromOwnReviews([{ state: "CHANGES_REQUESTED", commitId: first }]));
  const incremental = await prepareReviewContext(fromGitHub);
  assert.equal(incremental.mode, "incremental", "the App's last reviewed commit stands in for the state file");
  assert.equal(incremental.head, second);
  assert.deepEqual(incremental.files.map((file) => file.path), ["src/main/java/io/micronaut/Bar.java"]);
  assert.equal((await prepareReviewContext(privateOptions([], reviewStateFromOwnReviews([{ state: "APPROVED", commitId: second }])))).status, "already_reviewed");
  const many = Array.from({ length: 4 }, () => ({ state: "CHANGES_REQUESTED", commitId: first }));
  assert.equal((await prepareReviewContext(privateOptions([], reviewStateFromOwnReviews(many)))).status, "budget_used");
});

test("--fetch-only writes a sibling pull request's whole diff without recording a review", async () => {
  const fixture = createOrigin();
  const head = fixture.commit({ "src/main/java/io/micronaut/Foo.java": "class Foo { int z; }\n" }, "backport");
  const fetched = await fetchPullRequest(optionsFor(fixture, ["--fetch-only"]));
  assert.equal(fetched.status, "fetched");
  assert.equal(fetched.head, head);
  assert.match(await readFile(fetched.diffPath, "utf8"), /int z;/);
  assert.equal((await prepareReviewContext(optionsFor(fixture, ["--head", head]))).status, "ready", "nothing was marked reviewed");
});
