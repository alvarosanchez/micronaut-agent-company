import assert from "node:assert/strict";
import test from "node:test";

import { closeItem, parseArgs, searchQuery, skipReason, sweep } from "../skills/micronaut-steward/scripts/stale-sweep.mjs";

const item = (overrides = {}) => ({
  number: 7, state: "open", html_url: "https://github.com/micronaut-projects/micronaut-serialization/issues/7",
  repository_url: "https://api.github.com/repos/micronaut-projects/micronaut-serialization",
  author_association: "NONE", user: { login: "someone", type: "User" }, assignees: [], labels: [], ...overrides,
});

test("defaults: two years back, 40 items a run, serialization or the whole organization", () => {
  const options = parseArgs([], new Date("2026-11-30T10:00:00Z"));
  assert.equal(options.before, "2024-11-30");
  assert.equal(options.limit, 40);
  assert.equal(searchQuery(options, "issue"), "org:micronaut-projects is:issue is:open is:public archived:false updated:<2024-11-30");
  assert.match(searchQuery(parseArgs(["--repo", "micronaut-projects/micronaut-serialization"]), "pr"), /^repo:micronaut-projects\/micronaut-serialization is:pr/);
  assert.throws(() => parseArgs(["--repo", "other/repo"]), /micronaut-projects/);
});

test("maintainers', bots', assigned and acknowledged items are left alone", () => {
  assert.equal(skipReason(item()), undefined);
  assert.equal(skipReason(item({ author_association: "MEMBER" })), "maintainer author");
  assert.equal(skipReason(item({ author_association: "COLLABORATOR" })), "maintainer author");
  assert.equal(skipReason(item({ user: { login: "renovate[bot]", type: "Bot" } })), "bot author");
  assert.equal(skipReason(item({ assignees: [{ login: "x" }] })), "assigned");
  assert.equal(skipReason(item({ labels: [{ name: "status: validated" }] })), "label status: validated");
  assert.equal(skipReason(item({ state: "closed" })), "not open");
});

test("an issue is commented on, then labelled and closed as not planned; a pull request is closed through its own tool", async () => {
  const calls = [];
  const call = async (name, params) => calls.push([name, params]);
  await closeItem(item(), call);
  assert.deepEqual(calls.map(([name]) => name), ["add_issue_comment", "update_issue"]);
  assert.match(calls[0][1].body, /no activity for over two years/);
  assert.deepEqual(calls[1][1], { repository: "micronaut-projects/micronaut-serialization", issueNumber: 7, addLabels: ["status: stale", "closed: stale"], state: "closed", stateReason: "not_planned" });
  calls.length = 0;
  await closeItem(item({ pull_request: { url: "x" } }), call);
  assert.deepEqual(calls.map(([name]) => name), ["add_issue_comment", "update_issue", "update_pull_request"]);
  assert.deepEqual(calls[2][1], { repository: "micronaut-projects/micronaut-serialization", pullRequestNumber: 7, state: "closed" });
});

test("a dry run closes nothing, and a run stops at its limit and reports what remains", async () => {
  const items = [item(), item({ number: 8 }), item({ number: 9, author_association: "OWNER" })];
  const search = async (query) => (query.includes("is:issue") ? items : []);
  const closed = [];
  const dry = await sweep({ ...parseArgs(["--dry-run"]) }, { search, close: async (i) => closed.push(i.number), log: () => {}, pause: 0 });
  assert.deepEqual(closed, []);
  assert.equal(dry.candidates, 2);
  const real = await sweep({ ...parseArgs(["--limit", "1"]) }, { search, close: async (i) => closed.push(i.number), log: () => {}, pause: 0 });
  assert.deepEqual(closed, [7]);
  assert.equal(real.remaining, 1);
  assert.deepEqual(real.skipped, { "maintainer author": 1 });
});
