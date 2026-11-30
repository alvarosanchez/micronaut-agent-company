import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertAgentBranch, checkout, files, markPushed, merge, parseArgs } from "../skills/micronaut-agent-branch/scripts/agent-branch.mjs";

function sh(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  }).trim();
}

function origin() {
  const root = mkdtempSync(path.join(os.tmpdir(), "agent-branch-"));
  const work = path.join(root, "work");
  mkdirSync(path.join(work, "src"), { recursive: true });
  sh(work, "init", "--quiet", "-b", "4.7.x");
  writeFileSync(path.join(work, "src", "A.java"), "class A {}\n");
  writeFileSync(path.join(work, "old.txt"), "old\n");
  writeFileSync(path.join(work, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  sh(work, "add", ".");
  sh(work, "commit", "--quiet", "-m", "init");
  const bare = path.join(root, "origin.git");
  sh(root, "clone", "--quiet", "--bare", work, bare);
  sh(bare, "config", "uploadpack.allowFilter", "true");
  sh(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  return { root, bare, work };
}

const base = (root, bare) => ({ repo: "micronaut-projects/micronaut-serialization", remoteUrl: `file://${bare}` });

test("arguments: agent branches only, and files needs a message and an output", () => {
  assert.equal(assertAgentBranch("refs/heads/cliponaut/issue-1"), "cliponaut/issue-1");
  assert.throws(() => assertAgentBranch("4.7.x"), /cliponaut\//);
  assert.throws(() => parseArgs(["checkout", "--repo", "a/b", "--branch", "main", "--dir", "x"]), /cliponaut\//);
  assert.throws(() => parseArgs(["files", "--repo", "a/b", "--branch", "cliponaut/x", "--dir", "x", "--out", "o"]), /--message/);
  assert.equal(parseArgs(["checkout", "--repo", "A/B", "--branch", "cliponaut/x", "--dir", "x"]).remoteUrl, "https://github.com/a/b.git");
});

test("a new branch starts from its base and its changes become push_branch_files parameters", async () => {
  const { root, bare } = origin();
  const dir = path.join(root, "wt");
  await assert.rejects(checkout({ ...base(root, bare), branch: "cliponaut/issue-7", dir }), /give --base/);
  const state = await checkout({ ...base(root, bare), branch: "cliponaut/issue-7", base: "4.7.x", dir });
  assert.equal(state.exists, false);
  assert.equal(readFileSync(path.join(dir, "src", "A.java"), "utf8"), "class A {}\n");

  writeFileSync(path.join(dir, "src", "A.java"), "class A { int x; }\n");
  writeFileSync(path.join(dir, "src", "B.java"), "class B {}\n");
  rmSync(path.join(dir, "old.txt"));
  const out = path.join(root, "params.json");
  const summary = await files({ ...base(root, bare), branch: "cliponaut/issue-7", dir, message: "Fix A", out });
  assert.deepEqual(summary.files.sort(), ["D old.txt", "M src/A.java", "M src/B.java"]);
  const params = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(params.baseBranch, "4.7.x");
  assert.equal(params.expectedHeadSha, undefined);
  assert.equal(params.repository, "micronaut-projects/micronaut-serialization");
  assert.deepEqual(params.files.find((file) => file.path === "old.txt"), { path: "old.txt", delete: true });
  assert.equal(params.files.find((file) => file.path === "src/B.java").content, "class B {}\n");
});

test("forbidden, binary and unchanged worktrees are refused", async () => {
  const { root, bare } = origin();
  const dir = path.join(root, "wt");
  await checkout({ ...base(root, bare), branch: "cliponaut/issue-8", base: "4.7.x", dir });
  const out = path.join(root, "params.json");
  const args = { ...base(root, bare), branch: "cliponaut/issue-8", dir, message: "m", out };
  await assert.rejects(files(args), /Nothing changed/);
  writeFileSync(path.join(dir, "logo.png"), Buffer.from([0x89, 0x50, 0, 9, 9]));
  await assert.rejects(files(args), /binary/);
  sh(dir, "checkout", "--", "logo.png");
  mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(dir, ".github", "workflows", "x.yml"), "on: push\n");
  await assert.rejects(files(args), /may not change/);
  await assert.rejects(files({ ...args, branch: "cliponaut/other" }), /was checked out for/);
});

test("an existing branch is pushed with its expected head, and pushed moves the base forward", async () => {
  const { root, bare, work } = origin();
  sh(work, "checkout", "--quiet", "-b", "cliponaut/issue-9");
  writeFileSync(path.join(work, "NOTES.md"), "n\n");
  sh(work, "add", ".");
  sh(work, "commit", "--quiet", "-m", "first push");
  sh(work, "push", "--quiet", bare, "cliponaut/issue-9");
  const head = sh(work, "rev-parse", "HEAD");

  const dir = path.join(root, "wt");
  const state = await checkout({ ...base(root, bare), branch: "cliponaut/issue-9", dir });
  assert.equal(state.exists, true);
  assert.equal(state.headSha, head);
  writeFileSync(path.join(dir, "NOTES.md"), "n2\n");
  const out = path.join(root, "params.json");
  await files({ ...base(root, bare), branch: "cliponaut/issue-9", dir, message: "second", out });
  assert.equal(JSON.parse(readFileSync(out, "utf8")).expectedHeadSha, head);

  // Stand in for the plugin's commit of those files.
  writeFileSync(path.join(work, "NOTES.md"), "n2\n");
  sh(work, "commit", "--quiet", "-am", "second");
  sh(work, "push", "--quiet", bare, "cliponaut/issue-9");
  const pushed = sh(work, "rev-parse", "HEAD");
  await assert.rejects(markPushed(dir, head), /is at/);
  const next = await markPushed(dir, pushed);
  assert.equal(next.baseSha, pushed);
  await assert.rejects(files({ ...base(root, bare), branch: "cliponaut/issue-9", dir, message: "third", out }), /Nothing changed/);
});

test("merge brings the base into the branch, waits for conflicts to be resolved, and pushes every branch change", async () => {
  const { root, bare, work } = origin();
  sh(work, "checkout", "--quiet", "-b", "cliponaut/issue-11");
  writeFileSync(path.join(work, "src", "A.java"), "class A { int fix; }\n");
  writeFileSync(path.join(work, "src", "ATest.java"), "class ATest {}\n");
  sh(work, "add", ".");
  sh(work, "commit", "--quiet", "-m", "fix");
  sh(work, "push", "--quiet", bare, "cliponaut/issue-11");
  sh(work, "checkout", "--quiet", "4.7.x");
  writeFileSync(path.join(work, "src", "A.java"), "class A { int other; }\n");
  writeFileSync(path.join(work, "B.java"), "class B {}\n");
  sh(work, "add", ".");
  sh(work, "commit", "--quiet", "-m", "base moves");
  sh(work, "push", "--quiet", bare, "4.7.x");
  const baseSha = sh(work, "rev-parse", "HEAD");

  const dir = path.join(root, "wt");
  const args = { ...base(root, bare), branch: "cliponaut/issue-11", dir };
  await checkout(args);
  const result = await merge({ ...args, base: "4.7.x" });
  assert.equal(result.mergeSha, baseSha);
  assert.deepEqual(result.conflicted, ["src/A.java"]);
  const out = path.join(root, "merge.json");
  await assert.rejects(files({ ...args, message: "Merge 4.7.x", out }), /conflict markers/);
  writeFileSync(path.join(dir, "src", "A.java"), "class A { int other; int fix; }\n");
  await files({ ...args, message: "Merge 4.7.x", out });
  const params = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(params.mergeBranch, "4.7.x");
  // Against the base: the branch's own files only, not B.java that came from the base.
  assert.deepEqual(params.files.map((file) => file.path).sort(), ["src/A.java", "src/ATest.java"]);
  await assert.rejects(merge({ ...args, base: "4.7.x" }), /already in progress/);
});
