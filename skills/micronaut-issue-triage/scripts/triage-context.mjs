#!/usr/bin/env node
// Prepares the facts the QA Engineer needs to triage one issue, with no model call and no GitHub
// token: the fields of the issue form, the Micronaut version the reporter names, what is missing for
// a bug report, links the reporter attached (never to be run on the host), words that suggest a
// security report, search queries for duplicate candidates, and the repository's releases and
// maintenance branches read from a blobless mirror of the public repository.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const run = promisify(execFile);

const USAGE = `Usage:
  triage-context.mjs --repo owner/repo --issue-file <get_issue output as JSON>

Options:
  --state-dir <dir>    Mirror location (default: $MICRONAUT_TRIAGE_STATE_DIR or ~/.cache/micronaut-issue-triage)
  --remote-url <url>   Clone source (default: https://github.com/<repo>.git)

Prints one JSON object.`;

/** Issue form headings as GitHub renders them, mapped to field names. */
export const FORM_FIELDS = {
  "expected behavior": "expected",
  "expected behaviour": "expected",
  "actual behaviour": "actual",
  "actual behavior": "actual",
  "steps to reproduce": "steps",
  "environment information": "environment",
  "example application": "example",
  version: "version",
  "issue description": "description",
  "feature description": "description",
};

const SECURITY_WORDS = /\b(cve-\d{4}-\d+|vulnerabilit(y|ies)|exploit\w*|remote code execution|rce|xss|csrf|ssrf|xxe|sql injection|deserialization attack|path traversal|privilege escalation|security (issue|hole|flaw|bug)|ghsa-[a-z0-9-]+)\b/i;
const STOP_WORDS = new Set(("a an and are as at be but by can cannot could does doesn't don't for from has have how i if in "
  + "into is it its it's not of on or should that the this to using use was when where which while with without "
  + "work works working error issue bug problem micronaut").split(" "));

export function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${arg} needs a value.`);
      }
      index += 1;
      return next;
    };
    switch (arg) {
      case "--repo": options.repo = value().toLowerCase(); break;
      case "--issue-file": options.issueFile = value(); break;
      case "--state-dir": options.stateDir = value(); break;
      case "--remote-url": options.remoteUrl = value(); break;
      case "--help": case "-h": options.help = true; break;
      default: throw new Error(`Unknown option ${arg}.\n\n${USAGE}`);
    }
  }
  if (options.help) {
    return options;
  }
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(options.repo ?? "")) {
    throw new Error("--repo must be owner/repo.");
  }
  if (!options.issueFile) {
    throw new Error("--issue-file is required.");
  }
  options.stateDir = options.stateDir
    ?? process.env.MICRONAUT_TRIAGE_STATE_DIR
    ?? path.join(os.homedir(), ".cache", "micronaut-issue-triage");
  options.remoteUrl = options.remoteUrl ?? `https://github.com/${options.repo}.git`;
  return options;
}

/** The `### Heading` sections of an issue form body. "_No response_" counts as empty. */
export function parseIssueForm(body) {
  const fields = {};
  const text = String(body ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const sections = text.split(/^###\s+/m).slice(1);
  for (const section of sections) {
    const newline = section.indexOf("\n");
    const heading = (newline < 0 ? section : section.slice(0, newline)).trim().toLowerCase();
    const name = FORM_FIELDS[heading];
    if (!name) continue;
    const value = (newline < 0 ? "" : section.slice(newline + 1)).trim();
    fields[name] = value === "_No response_" ? "" : value;
  }
  return fields;
}

/** The first x.y.z version in a text, such as "4.7.2" or "Micronaut 4.10.0-M1". */
export function parseVersion(text) {
  const match = String(text ?? "").match(/\b(\d+)\.(\d+)\.(\d+)(?:[-.]([0-9A-Za-z.-]+))?\b/);
  return match ? { text: match[0], major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), preRelease: match[4] ?? null } : null;
}

/** What a bug report lacks before anyone can reproduce it. */
export function missingForBug(fields) {
  const missing = [];
  if (!parseVersion(fields.version)) missing.push("version");
  if (!fields.steps && !fields.example) missing.push("steps or example");
  if (!fields.actual && !fields.description) missing.push("actual behaviour");
  return missing;
}

export function extractLinks(text) {
  const links = String(text ?? "").match(/https?:\/\/[^\s<>\]"'`]+/g) ?? [];
  return [...new Set(links.map((link) => link.replace(/[).,;:!?]+$/, "")))];
}

/** Up to three search queries for duplicate candidates: identifiers first, then the title's words. */
export function searchQueries(title, body) {
  const words = String(title ?? "").split(/[^A-Za-z0-9_.@$-]+/).filter(Boolean);
  const identifiers = [...new Set([...words, ...String(body ?? "").split(/[^A-Za-z0-9_.@$]+/)]
    .filter((word) => /^[A-Z][a-z0-9]+[A-Z]\w*$/.test(word) || /Exception$|Error$/.test(word) || /^@[A-Z]\w+$/.test(word)))]
    .slice(0, 3);
  const keywords = words.filter((word) => word.length > 2 && !STOP_WORDS.has(word.toLowerCase())).slice(0, 6);
  return [...new Set([
    identifiers.join(" "),
    keywords.join(" "),
    keywords.slice(0, 3).join(" "),
  ].map((query) => query.trim()).filter(Boolean))];
}

/** Orders branch names such as 4.9.x and 4.10.x by their numbers, not as text. */
export function compareBranchNames(left, right) {
  const [leftMajor, leftMinor] = left.split(".").map(Number);
  const [rightMajor, rightMinor] = right.split(".").map(Number);
  return leftMajor - rightMajor || leftMinor - rightMinor;
}

function compareVersions(left, right) {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

/** Final releases from tag names such as v4.7.2 or 4.7.2, newest first. */
export function parseReleaseTags(lsRemoteOutput) {
  const versions = [];
  for (const line of String(lsRemoteOutput ?? "").split("\n")) {
    const match = line.match(/refs\/tags\/v?(\d+)\.(\d+)\.(\d+)$/);
    if (match) versions.push({ text: `${match[1]}.${match[2]}.${match[3]}`, tag: line.slice(line.indexOf("refs/tags/") + 10), major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) });
  }
  return versions.sort((left, right) => compareVersions(right, left));
}

/** Maintenance branches named like 4.7.x, and the default branch from the symbolic HEAD line. */
export function parseBranches(lsRemoteOutput) {
  let defaultBranch = null;
  const branches = [];
  for (const line of String(lsRemoteOutput ?? "").split("\n")) {
    const head = line.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/);
    if (head) defaultBranch = head[1];
    const branch = line.match(/refs\/heads\/(\d+\.\d+\.x)$/);
    if (branch) branches.push(branch[1]);
  }
  return { defaultBranch, branches: [...new Set(branches)] };
}

export function projectVersion(gradleProperties) {
  const match = String(gradleProperties ?? "").match(/^projectVersion\s*=\s*(\S+)\s*$/m);
  return match ? match[1] : null;
}

/**
 * The release facts for a fix: the latest release, the branch whose projectVersion is the next
 * patch of it (fixes go there), and how the reported version relates to the latest release.
 */
export function releaseFacts(releases, branchVersions, reported) {
  const latest = releases[0] ?? null;
  const nextPatch = latest ? `${latest.major}.${latest.minor}.${latest.patch + 1}-SNAPSHOT` : null;
  const fixBranch = Object.entries(branchVersions).find(([, version]) => version === nextPatch)?.[0] ?? null;
  let reportedVsLatest = null;
  if (reported && latest) {
    const order = compareVersions(reported, latest);
    reportedVsLatest = order === 0 ? "latest" : order > 0 ? "newer" : reported.major === latest.major && reported.minor === latest.minor ? "older patch" : "older minor or major";
  }
  return {
    latestRelease: latest?.text ?? null,
    nextPatch,
    fixBranch,
    branchVersions,
    reportedVsLatest,
    newerReleasesThanReported: reported ? releases.filter((release) => compareVersions(release, reported) > 0).slice(0, 10).map((release) => release.text) : [],
  };
}

/**
 * The Gradle projects a settings file includes, with the path Gradle knows them by. Micronaut's
 * build renames every project to micronaut-<name> when the settings turn on standardized names.
 */
/** String literals on the settings lines that configure one micronautBuild list property. */
function settingsPrefixes(text, property, defaults) {
  let prefixes = [...defaults];
  for (const line of text.matchAll(new RegExp(`${property}\\b([^\\n]*)`, "g"))) {
    const values = [...line[1].matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
    prefixes = /^\s*(\.set\s*\(|=)/.test(line[1]) ? values : [...prefixes, ...values];
  }
  return prefixes;
}

/**
 * Gradle paths of the settings file's projects. With `useStandardizedProjectNames`, Micronaut's
 * build renames each project to `micronaut-<name>` from the root down, except names starting with a
 * non-standard name prefix (`micronaut-`, `test-suite` by default) and paths starting with a
 * non-standard path prefix (`:examples:` by default), as micronaut-build's settings plugin does.
 */
export function parseGradleProjects(settings) {
  const text = String(settings ?? "");
  const standardized = /useStandardizedProjectNames(\.set\(\s*true\s*\)|\s*=\s*true)/.test(text);
  const namePrefixes = settingsPrefixes(text, "nonStandardProjectNamePrefixes", ["micronaut-", "test-suite"]);
  const pathPrefixes = settingsPrefixes(text, "nonStandardProjectPathPrefixes", [":examples:"]);
  const explicitNames = new Map([...text.matchAll(/project\(\s*["']:?([^"']+)["']\s*\)\.name\s*=\s*["']([^"']+)["']/g)]
    .map((match) => [match[1], match[2]]));
  const projects = [];
  for (const call of text.matchAll(/^\s*include\s*\(?([^)\n]*)\)?/gm)) {
    for (const name of call[1].matchAll(/["']([^"']+)["']/g)) {
      const segments = name[1].replace(/^:/, "").split(":");
      let renamedPath = "";
      for (let index = 0; index < segments.length; index += 1) {
        let segment = explicitNames.get(segments.slice(0, index + 1).join(":")) ?? segments[index];
        const candidatePath = `${renamedPath}:${segment}`;
        if (standardized && !namePrefixes.some((prefix) => segment.startsWith(prefix))
          && !pathPrefixes.some((prefix) => candidatePath.startsWith(prefix))) {
          segment = `micronaut-${segment}`;
        }
        renamedPath = `${renamedPath}:${segment}`;
      }
      projects.push({ dir: segments.join("/"), path: renamedPath });
    }
  }
  return projects;
}

/** Commits on the fix branch since the latest release, newest first: fixes not released yet. */
export function parseCommitLog(log) {
  return String(log ?? "").split("\n").filter(Boolean).map((line) => {
    const [sha, ...subject] = line.split("\t");
    return { sha, subject: subject.join("\t") };
  });
}

async function git(gitDir, args, { allowFailure = false } = {}) {
  try {
    const { stdout } = await run("git", ["--git-dir", gitDir, ...args], { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    if (allowFailure) return undefined;
    throw new Error(`git ${args.join(" ")} failed: ${error.stderr?.toString().trim() || error.message}`);
  }
}

async function ensureMirror(options) {
  const gitDir = path.join(options.stateDir, "repos", `${options.repo}.git`);
  if (!existsSync(gitDir)) {
    await mkdir(path.dirname(gitDir), { recursive: true });
    await run("git", ["init", "--bare", "--quiet", gitDir]);
    await git(gitDir, ["remote", "add", "origin", options.remoteUrl]);
    await git(gitDir, ["config", "remote.origin.promisor", "true"]);
    await git(gitDir, ["config", "remote.origin.partialclonefilter", "blob:none"]);
  }
  return gitDir;
}

/** Reads the repository's releases and the projectVersion of its default and maintenance branches. */
export async function readRepositoryFacts(options) {
  const gitDir = await ensureMirror(options);
  const [tags, heads] = await Promise.all([
    git(gitDir, ["ls-remote", "--tags", "--refs", "origin"]),
    git(gitDir, ["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"]),
  ]);
  const releases = parseReleaseTags(tags);
  const { defaultBranch, branches } = parseBranches(heads);
  const candidates = [...new Set([defaultBranch, ...[...branches].sort(compareBranchNames).reverse().slice(0, 3)].filter(Boolean))];
  await git(gitDir, ["fetch", "--quiet", "--no-tags", "--depth=1", "--filter=blob:none", "origin",
    ...candidates.map((branch) => `+refs/heads/${branch}:refs/heads/${branch}`)]);
  const branchVersions = {};
  for (const branch of candidates) {
    branchVersions[branch] = projectVersion(await git(gitDir, ["show", `refs/heads/${branch}:gradle.properties`], { allowFailure: true }));
  }
  return { gitDir, defaultBranch, releases, branchVersions };
}

/** The fix branch's Gradle projects and the commits it has on top of the latest release. */
export async function readFixBranchFacts(gitDir, fixBranch, latestTag) {
  if (!fixBranch) return { gradleProjects: [], unreleasedCommits: null };
  const settings = await git(gitDir, ["show", `refs/heads/${fixBranch}:settings.gradle.kts`], { allowFailure: true })
    ?? await git(gitDir, ["show", `refs/heads/${fixBranch}:settings.gradle`], { allowFailure: true });
  let unreleasedCommits = null;
  if (latestTag) {
    const fetched = await git(gitDir, ["fetch", "--quiet", "--no-tags", `--shallow-exclude=refs/tags/${latestTag}`, "--filter=blob:none", "origin",
      `+refs/heads/${fixBranch}:refs/heads/${fixBranch}`], { allowFailure: true });
    if (fetched !== undefined) {
      unreleasedCommits = parseCommitLog(await git(gitDir, ["log", "--format=%h%x09%s", "-n", "50", `refs/heads/${fixBranch}`], { allowFailure: true }));
    }
  }
  return { gradleProjects: parseGradleProjects(settings), unreleasedCommits };
}

export async function prepareTriageContext(options, readFacts = readRepositoryFacts) {
  const issue = JSON.parse(await readFile(options.issueFile, "utf8"));
  const body = issue.body ?? "";
  const fields = parseIssueForm(body);
  const reported = parseVersion(fields.version) ?? parseVersion(fields.environment) ?? null;
  const facts = await readFacts(options);
  const release = releaseFacts(facts.releases, facts.branchVersions, reported);
  const fixFacts = facts.gitDir ? await readFixBranchFacts(facts.gitDir, release.fixBranch, facts.releases[0]?.tag) : { gradleProjects: [], unreleasedCommits: null };
  const form = Object.keys(fields).some((name) => ["expected", "actual", "steps", "version"].includes(name)) ? "bug_report"
    : fields.description !== undefined ? "other" : "none";
  return {
    status: "ready",
    repository: options.repo,
    issue: issue.number ?? issue.issueNumber ?? null,
    form,
    fields,
    reportedVersion: reported?.text ?? null,
    missingForBug: missingForBug(fields),
    links: extractLinks(body),
    securitySuspect: SECURITY_WORDS.test(`${issue.title ?? ""}\n${body}`),
    searchQueries: searchQueries(issue.title, body),
    defaultBranch: facts.defaultBranch,
    mirror: facts.gitDir,
    ...release,
    ...fixFacts,
  };
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
      return;
    }
    console.log(JSON.stringify(await prepareTriageContext(options), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  await main();
}
