import assert from "node:assert/strict";
import test from "node:test";

import { bumpRepository, bumpSettings, dropRemovedChecks, campaign, compareVersions, parseArgs, pullRequestBody, readRepository } from "../skills/micronaut-agent-branch/scripts/build-bump.mjs";

const groovy = "plugins {\n    id 'io.micronaut.build.shared.settings' version '8.1.5'\n}\n";
const kotlin = "plugins {\n    id(\"io.micronaut.build.shared.settings\") version \"8.0.0-M18\"\n}\n";

test("only the plugin's version changes, in Groovy and Kotlin settings", () => {
  assert.equal(bumpSettings(groovy, "8.2.3").content, groovy.replace("8.1.5", "8.2.3"));
  assert.equal(bumpSettings(kotlin, "8.2.3").content, kotlin.replace("8.0.0-M18", "8.2.3"));
  assert.equal(bumpSettings(kotlin, "8.2.3").current, "8.0.0-M18");
});

test("current, newer, legacy and unusual settings are left alone", () => {
  assert.equal(bumpSettings(groovy.replace("8.1.5", "8.2.3"), "8.2.3").reason, "already 8.2.3");
  assert.equal(bumpSettings(groovy.replace("8.1.5", "8.3.0"), "8.2.3").reason, "already 8.3.0");
  assert.equal(bumpSettings(groovy.replace("8.1.5", "7.6.6"), "8.2.3").reason, "legacy 7.6.6");
  assert.equal(bumpSettings("plugins {}\n", "8.2.3").reason, "plugin not applied");
  assert.equal(bumpSettings(groovy.replace("'8.1.5'", "'$v'"), "8.2.3").reason, "version $v not a literal");
  assert.equal(compareVersions("8.0.0-M18", "8.0.0"), -1);
  assert.equal(compareVersions("8.10.0", "8.2.3"), 1);
});

test("arguments name micronaut-projects repositories and an exact version", () => {
  assert.deepEqual(parseArgs(["--version", "8.2.3", "--repos", "micronaut-projects/micronaut-core, micronaut-projects/micronaut-data"]).repos,
    ["micronaut-projects/micronaut-core", "micronaut-projects/micronaut-data"]);
  assert.throws(() => parseArgs(["--version", "8.2", "--repos", "micronaut-projects/micronaut-core"]), /X\.Y\.Z/);
  assert.throws(() => parseArgs(["--version", "8.2.3", "--repos", "other/repo"]), /micronaut-projects/);
  assert.throws(() => parseArgs(["--version", "8.2.3"]), /1 to 40/);
});

test("a repository gets one push and one pull request to its default branch, as the App", async () => {
  const calls = [];
  const read = async () => ({ base: "5.3.x", file: "settings.gradle", content: groovy });
  const result = await bumpRepository("micronaut-projects/micronaut-core", { version: "8.2.3" }, { read, call: async (name, params) => calls.push([name, params]) });
  assert.deepEqual(result, { repository: "micronaut-projects/micronaut-core", action: "opened", base: "5.3.x", from: "8.1.5", files: ["settings.gradle"] });
  assert.deepEqual(calls.map(([name]) => name), ["push_branch_files", "create_pull_request"]);
  assert.equal(calls[0][1].branch, "cliponaut/micronaut-build-8.2.3");
  assert.equal(calls[0][1].baseBranch, "5.3.x");
  assert.deepEqual(calls[0][1].files, [{ path: "settings.gradle", content: groovy.replace("8.1.5", "8.2.3") }]);
  assert.equal(calls[1][1].base, "5.3.x");
  assert.equal(calls[1][1].draft, undefined);
  assert.match(calls[1][1].body, /\| \*\*Risk tier\*\*\s+\| T2\s+\|/);
  assert.match(pullRequestBody("8.1.5", "8.2.3"), /from 8\.1\.5 to 8\.2\.3/);
});

test("an existing branch, a dry run and a failure open nothing", async () => {
  const fetches = {
    "https://api.github.com/repos/micronaut-projects/micronaut-core": { status: 200, body: { default_branch: "5.3.x" } },
    "https://api.github.com/repos/micronaut-projects/micronaut-core/branches/cliponaut%2Fmicronaut-build-8.2.3": { status: 200, body: {} },
  };
  const fetchImpl = async (url) => {
    const answer = fetches[url] ?? { status: 404, body: {} };
    return { ok: answer.status === 200, status: answer.status, json: async () => answer.body, text: async () => "" };
  };
  assert.equal((await readRepository("micronaut-projects/micronaut-core", "cliponaut/micronaut-build-8.2.3", fetchImpl)).reason, "branch cliponaut/micronaut-build-8.2.3 exists");
  const call = async () => assert.fail("no call in a dry run");
  const dry = await bumpRepository("micronaut-projects/micronaut-core", { version: "8.2.3", dryRun: true }, { read: async () => ({ base: "5.3.x", file: "settings.gradle", content: groovy }), call });
  assert.equal(dry.action, "would-open");
  const summary = await campaign({ repos: ["a", "b"], version: "8.2.3", dryRun: false }, {
    bump: async (repository) => { if (repository === "a") throw new Error("boom"); return { repository, action: "skipped", reason: "legacy 7.6.6" }; },
    log: () => {}, pause: 0,
  });
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.skipped, { "legacy 7.6.6": 1 });
});

test("the JavadocStyle check that Checkstyle 13.11 removed goes in the same commit", async () => {
  const config = "<module name=\"TreeWalker\">\n        <module name=\"JavadocType\"/>\n        <module name=\"JavadocStyle\"/>\n        <module name=\"MissingJavadocType\"/>\n</module>\n";
  assert.equal(dropRemovedChecks(config), config.replace("        <module name=\"JavadocStyle\"/>\n", ""));
  assert.equal(dropRemovedChecks(config.replace("        <module name=\"JavadocStyle\"/>\n", "")), undefined);
  const block = "<module name=\"TreeWalker\">\n        <module name=\"JavadocStyle\">\n            <property name=\"checkFirstSentence\" value=\"false\"/>\n        </module>\n        <module name=\"JavadocType\"/>\n</module>\n";
  assert.equal(dropRemovedChecks(block), "<module name=\"TreeWalker\">\n        <module name=\"JavadocType\"/>\n</module>\n");
  const calls = [];
  const read = async () => ({ base: "1.0.x", file: "settings.gradle", content: groovy, checkstyle: config });
  const result = await bumpRepository("micronaut-projects/micronaut-aot", { version: "8.2.3" }, { read, call: async (name, params) => calls.push([name, params]) });
  assert.deepEqual(result.files, ["settings.gradle", "config/checkstyle/checkstyle.xml"]);
  assert.doesNotMatch(calls[0][1].files[1].content, /JavadocStyle/);
  assert.match(calls[0][1].files[1].content, /JavadocType/);
});
