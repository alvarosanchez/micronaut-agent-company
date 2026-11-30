import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  compareBranchNames,
  extractLinks,
  parseCommitLog,
  parseGradleProjects,
  missingForBug,
  parseBranches,
  parseIssueForm,
  parseReleaseTags,
  parseVersion,
  prepareTriageContext,
  readRepositoryFacts,
  releaseFacts,
  searchQueries,
} from "../skills/micronaut-issue-triage/scripts/triage-context.mjs";

const BUG_FORM = `### Expected Behavior

A record with a compact constructor deserializes.

### Actual Behaviour

\`SerdeException: No bean introspection\` is thrown.

### Steps To Reproduce

1. Annotate a record with @Serdeable
2. Deserialize it

### Environment Information

- JDK Version: 25

### Example Application

https://github.com/reporter/sample

### Version

4.7.2
`;

function sh(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  }).trim();
}

test("the issue form fields are read and _No response_ counts as empty", () => {
  const fields = parseIssueForm(BUG_FORM.replace("- JDK Version: 25", "_No response_"));
  assert.equal(fields.version, "4.7.2");
  assert.match(fields.steps, /^1\. Annotate/);
  assert.equal(fields.environment, "");
  assert.equal(fields.example, "https://github.com/reporter/sample");
  assert.deepEqual(parseIssueForm("Free text without a form"), {});
  assert.deepEqual(parseIssueForm("### Issue description\n\nThe guide is wrong."), { description: "The guide is wrong." });
});

test("a bug report lacks a version, a reproduction or the actual behaviour", () => {
  assert.deepEqual(missingForBug(parseIssueForm(BUG_FORM)), []);
  assert.deepEqual(missingForBug({ version: "latest" }), ["version", "steps or example", "actual behaviour"]);
  assert.deepEqual(missingForBug({ version: "4.7.2", example: "https://x", description: "fails" }), []);
});

test("versions, links and search queries", () => {
  assert.deepEqual(parseVersion("Micronaut 4.10.0-M1 on JDK 25"), { text: "4.10.0-M1", major: 4, minor: 10, patch: 0, preRelease: "M1" });
  assert.equal(parseVersion("latest"), null);
  assert.deepEqual(extractLinks("see https://github.com/a/b and (https://x.io/y). Again https://github.com/a/b"), ["https://github.com/a/b", "https://x.io/y"]);
  const queries = searchQueries("SerdeException when a record has a compact constructor", "uses @Serdeable on a BeanIntrospection");
  assert.equal(queries[0], "SerdeException @Serdeable BeanIntrospection");
  assert.equal(queries[1], "SerdeException record compact constructor");
  assert.ok(queries.length <= 3);
});

test("release facts name the fix branch whose projectVersion is the next patch", () => {
  const releases = parseReleaseTags([
    "a refs/tags/v4.7.1", "b refs/tags/v4.7.2", "c refs/tags/v4.6.9", "d refs/tags/v4.8.0-M1", "e refs/tags/latest",
  ].join("\n"));
  assert.deepEqual(releases.map((release) => release.text), ["4.7.2", "4.7.1", "4.6.9"]);
  assert.deepEqual(parseBranches("ref: refs/heads/4.8.x\tHEAD\nx\trefs/heads/4.8.x\ny\trefs/heads/4.7.x\nz\trefs/heads/feature"), {
    defaultBranch: "4.8.x",
    branches: ["4.8.x", "4.7.x"],
  });
  const facts = releaseFacts(releases, { "4.8.x": "4.8.0-SNAPSHOT", "4.7.x": "4.7.3-SNAPSHOT" }, parseVersion("4.6.9"));
  assert.equal(facts.latestRelease, "4.7.2");
  assert.equal(facts.fixBranch, "4.7.x");
  assert.equal(facts.reportedVsLatest, "older minor or major");
  assert.deepEqual(facts.newerReleasesThanReported, ["4.7.2", "4.7.1"]);
  assert.equal(releaseFacts(releases, {}, parseVersion("4.7.0")).reportedVsLatest, "older patch");
  assert.equal(releaseFacts(releases, {}, null).fixBranch, null);
});

test("the context flags security words and reads a real mirror", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "triage-context-"));
  const work = path.join(root, "work");
  mkdirSync(work);
  sh(work, "init", "--quiet", "-b", "4.8.x");
  writeFileSync(path.join(work, "gradle.properties"), "projectVersion=4.8.0-SNAPSHOT\n");
  sh(work, "add", ".");
  sh(work, "commit", "--quiet", "-m", "init");
  sh(work, "tag", "v4.7.2");
  sh(work, "checkout", "--quiet", "-b", "4.7.x");
  writeFileSync(path.join(work, "gradle.properties"), "projectVersion=4.7.3-SNAPSHOT\n");
  writeFileSync(path.join(work, "settings.gradle.kts"), 'include("serde-api")\nuseStandardizedProjectNames.set(true)\n');
  sh(work, "add", ".");
  sh(work, "commit", "--quiet", "-m", "patch line");
  sh(work, "commit", "--quiet", "--allow-empty", "-m", "Fix nested sealed discriminator");
  sh(work, "checkout", "--quiet", "4.8.x");
  const origin = path.join(root, "origin.git");
  sh(root, "clone", "--quiet", "--bare", work, origin);
  sh(origin, "config", "uploadpack.allowFilter", "true");

  const issueFile = path.join(root, "issue.json");
  writeFileSync(issueFile, JSON.stringify({ number: 7, title: "Possible RCE through deserialization", body: BUG_FORM }));
  const context = await prepareTriageContext({
    repo: "micronaut-projects/micronaut-serialization",
    issueFile,
    stateDir: path.join(root, "state"),
    remoteUrl: `file://${origin}`,
  }, readRepositoryFacts);

  assert.equal(context.form, "bug_report");
  assert.equal(context.reportedVersion, "4.7.2");
  assert.equal(context.securitySuspect, true);
  assert.equal(context.defaultBranch, "4.8.x");
  assert.equal(context.latestRelease, "4.7.2");
  assert.equal(context.fixBranch, "4.7.x");
  assert.equal(context.reportedVsLatest, "latest");
  assert.deepEqual(context.links, ["https://github.com/reporter/sample"]);
  assert.deepEqual(context.gradleProjects, [{ dir: "serde-api", path: ":micronaut-serde-api" }]);
  assert.deepEqual(context.unreleasedCommits.map((commit) => commit.subject), ["Fix nested sealed discriminator", "patch line"]);
});

test("Gradle project paths follow Micronaut's standardized names", () => {
  const kts = 'include("serde-api")\ninclude("doc-examples:example-kotlin")\nconfigure<X> {\n    useStandardizedProjectNames.set(true)\n}\n';
  assert.deepEqual(parseGradleProjects(kts), [
    { dir: "serde-api", path: ":micronaut-serde-api" },
    { dir: "doc-examples/example-kotlin", path: ":micronaut-doc-examples:micronaut-example-kotlin" },
  ]);
  assert.deepEqual(parseGradleProjects("include 'core', ':tests:tck'\n"), [
    { dir: "core", path: ":core" },
    { dir: "tests/tck", path: ":tests:tck" },
  ]);
  assert.deepEqual(parseCommitLog("abc1234\tFix it\n"), [{ sha: "abc1234", subject: "Fix it" }]);
});

test("test suites, micronaut- names and configured prefixes keep their names, as micronaut-build does", () => {
  const groovy = [
    "include 'test-suite-tck-serde'",
    "include 'micronaut-already'",
    "include 'test-suite-graal:inner'",
    "include 'legacy'",
    "project(':legacy').name = 'old-name'",
    "micronautBuild {",
    "    useStandardizedProjectNames = true",
    "    nonStandardProjectNamePrefixes.add('benchmarks')",
    "}",
    "include 'benchmarks-jmh'",
  ].join("\n");
  assert.deepEqual(parseGradleProjects(groovy), [
    { dir: "test-suite-tck-serde", path: ":test-suite-tck-serde" },
    { dir: "micronaut-already", path: ":micronaut-already" },
    { dir: "test-suite-graal/inner", path: ":test-suite-graal:micronaut-inner" },
    { dir: "legacy", path: ":micronaut-old-name" },
    { dir: "benchmarks-jmh", path: ":benchmarks-jmh" },
  ]);
  assert.deepEqual(parseGradleProjects("include 'a'\nuseStandardizedProjectNames = true\nnonStandardProjectNamePrefixes.set(['a'])\ninclude 'test-suite'\n"), [
    { dir: "a", path: ":a" },
    { dir: "test-suite", path: ":micronaut-test-suite" },
  ]);
});

test("maintenance branches are ordered by number, so 4.10.x comes after 4.9.x", () => {
  assert.deepEqual(["4.9.x", "4.10.x", "3.11.x", "4.2.x"].sort(compareBranchNames), ["3.11.x", "4.2.x", "4.9.x", "4.10.x"]);
});
