import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { closeItem, findPluginTool, parseArgs, parseMaintainers, searchQuery, skipReason, sweep, wasReopened } from "../skills/micronaut-steward/scripts/stale-sweep.mjs";

const M = ["--maintainers", "maintainers.txt"];

const item = (overrides = {}) => ({
  number: 7, state: "open", html_url: "https://github.com/micronaut-projects/micronaut-serialization/issues/7",
  repository_url: "https://api.github.com/repos/micronaut-projects/micronaut-serialization",
  author_association: "NONE", user: { login: "someone", type: "User" }, assignees: [], labels: [], ...overrides,
});

test("defaults: two years back, 40 items a run, serialization or the whole organization", () => {
  const options = parseArgs(M, new Date("2026-11-30T10:00:00Z"));
  assert.equal(options.before, "2024-11-30");
  assert.equal(options.limit, 40);
  assert.equal(searchQuery(options, "issue"), "org:micronaut-projects is:issue is:open is:public archived:false updated:<2024-11-30");
  assert.match(searchQuery(parseArgs([...M, "--repo", "micronaut-projects/micronaut-serialization"]), "pr"), /^repo:micronaut-projects\/micronaut-serialization is:pr/);
  assert.throws(() => parseArgs([...M, "--repo", "other/repo"]), /micronaut-projects/);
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

test("the maintainers file is required and protects private members the anonymous association misses", () => {
  assert.throws(() => parseArgs([]), /--maintainers is required/);
  assert.equal(parseArgs(["--help"]).help, true);
  const maintainers = parseMaintainers("# org members\nGraemeRocher\n\nmicronaut-build  # release account\n");
  assert.deepEqual([...maintainers], ["graemerocher", "micronaut-build"]);
  assert.throws(() => parseMaintainers("# nobody\n"), /no logins/);
  assert.equal(skipReason(item({ author_association: "CONTRIBUTOR", user: { login: "graemerocher", type: "User" } }), maintainers), "maintainer author");
  assert.equal(skipReason(item({ user: { login: "micronaut-build", type: "User" } }), maintainers), "maintainer author");
  assert.equal(skipReason(item(), maintainers), undefined);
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
  const reopened = async () => false;
  const dry = await sweep({ ...parseArgs([...M, "--dry-run"]) }, { search, close: async (i) => closed.push(i.number), reopened, log: () => {}, pause: 0 });
  assert.deepEqual(closed, []);
  assert.equal(dry.candidates, 2);
  const real = await sweep({ ...parseArgs([...M, "--limit", "1"]) }, { search, close: async (i) => closed.push(i.number), reopened, log: () => {}, pause: 0 });
  assert.deepEqual(closed, [7]);
  assert.equal(real.remaining, 1);
  assert.deepEqual(real.skipped, { "maintainer author": 1 });
});

test("an item anyone reopened is left alone, and a rate limit stops the run with the rest remaining", async () => {
  const items = [item(), item({ number: 8 }), item({ number: 9 })];
  const search = async (query) => (query.includes("is:issue") ? items : []);
  const closed = [];
  const reopened = async (i) => {
    if (i.number === 7) return true;
    if (i.number === 9) throw Object.assign(new Error("403"), { rateLimited: true });
    return false;
  };
  const summary = await sweep(parseArgs(M), { search, close: async (i) => closed.push(i.number), reopened, log: () => {}, pause: 0 });
  assert.deepEqual(closed, [8]);
  assert.deepEqual(summary.skipped, { reopened: 1 });
  assert.equal(summary.rateLimited, true);
  assert.equal(summary.remaining, 1);
  assert.equal(summary.candidates, 2);
});

test("reopen history comes from state_reason or the item's events", async () => {
  assert.equal(await wasReopened(item({ state_reason: "reopened" }), async () => assert.fail("no request needed")), true);
  const answer = (events, status = 200) => async (url) => {
    assert.match(url, /repos\/micronaut-projects\/micronaut-serialization\/issues\/7\/events/);
    return { ok: status === 200, status, json: async () => events, text: async () => "limit" };
  };
  assert.equal(await wasReopened(item(), answer([{ event: "labeled" }, { event: "reopened" }])), true);
  assert.equal(await wasReopened(item(), answer([{ event: "labeled" }])), false);
  await assert.rejects(wasReopened(item(), answer([], 403)), (error) => error.rateLimited === true);
});

test("the plugin-tool helper is found next to this skill, also under a hashed directory name", () => {
  const skills = mkdtempSync(path.join(tmpdir(), "skills-"));
  assert.throws(() => findPluginTool(skills), /--plugin-tool/);
  const scripts = path.join(skills, "paperclip-plugin-tools--351cbd7e9f", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, "plugin-tool.mjs"), "");
  assert.equal(findPluginTool(skills), path.join(scripts, "plugin-tool.mjs"));
});
