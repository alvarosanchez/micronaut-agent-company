#!/usr/bin/env node
// Prepares what the Reviewer reads for one pull request, with no model call and no GitHub token
// (with --private, it reads from the GitHub plugin's read-only mirror of the repository):
// a blobless mirror of the repository, the diff to review (only the change since the last
// reviewed commit when that is safe), lock files and generated files left out, a per-file area
// summary, and the diff split into parts that each fit one read. `--mark-reviewed` records the reviewed head so
// the next run reviews only what changed after it.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
/** Extra git environment: in --private mode, trust the plugin's mirror (owned by the plugin worker). */
let privateGitEnv = {};
/** How long --private waits for the plugin's mirror to finish syncing. */
export const PRIVATE_MIRROR_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Largest diff part, in characters. It bounds how much of the diff the Reviewer reads at once so a
 * large pull request is reviewed part by part within the model's context window; it never skips one.
 */
export const DEFAULT_PART_CHARS = 120_000;
export const AGENTS_MD_MAX_CHARS = 20_000;
/** Reviews of one pull request after which only a mention (`--full`) starts another. */
export const MAX_REVIEWS_PER_PULL_REQUEST = 4;
const CONCLUSIONS = new Set(["success", "failure", "neutral"]);

/** Paths whose diff nobody reviews by hand. They are listed, but left out of the diff. */
export const EXCLUDED_PATH_PATTERNS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /\.lock$/,
  /\.lockfile$/,
  /(^|\/)gradle\/wrapper\//,
  /(^|\/)gradlew(\.bat)?$/,
  /(^|\/)gradle\/verification-metadata\.xml$/,
  /(^|\/)build\/generated\//,
  /(^|\/)src\/generated\//,
  /\.min\.(js|css)$/,
];

const USAGE = `Usage:
  review-context.mjs --repo owner/repo --pr <number> --base <branch> [--head <sha>] [--part-chars <chars>]
  review-context.mjs --mark-reviewed --repo owner/repo --pr <number> --head <sha> --conclusion <success|failure|neutral>
  review-context.mjs --fetch-only --repo owner/repo --pr <number> --base <branch>

Options:
  --state-dir <dir>    Mirror and state location (default: $MICRONAUT_REVIEW_STATE_DIR or ~/.cache/micronaut-pr-review)
  --remote-url <url>   Clone source (default: https://github.com/<repo>.git)
  --private            The repository is private: bring the GitHub plugin's read-only mirror up to
                       date (sync_private_mirror; no token reaches this script) and read from it,
                       which the sandbox must mount read-only, take the reviewed commit
                       and the review count from the App's own reviews (get_pull_request) instead of
                       the state directory, and check the head out into <state-dir>/tree, because
                       git calls outside this script cannot fetch missing blobs
  --plugin-tool <path> plugin-tool.mjs for --private (default: the paperclip-plugin-tools skill next to this one)
  --part-chars <n>     Largest diff part in characters (default 120000); the diff is split at file boundaries
  --full               Ignore the last reviewed commit and the review count, and prepare the whole
                       pull request diff (a maintainer asked for a fresh review)
  --conclusion <c>     With --mark-reviewed: the review's verdict (success, failure or neutral)
  --no-new-changes     With --mark-reviewed: the commit brought nothing new; the review count stays
  --fetch-only         Only fetch another pull request (such as a backport of the same fix) and its
                       base into the mirror as refs/pr/<number> and refs/base/<branch>, and print
                       its head and merge base; nothing is reviewed or recorded

Prints one JSON object. "status" is "ready", "stale" (the pull request has a newer head than --head),
"already_reviewed" (--head was reviewed before), "no_new_changes" (the commits since the last review
only merge the base branch in) or "budget_used" (the pull request had its reviews; only a mention
starts another).`;

export function parseArgs(argv) {
  const options = { partChars: DEFAULT_PART_CHARS, full: false, markReviewed: false };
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
      case "--pr": options.pr = Number(value()); break;
      case "--base": options.base = value(); break;
      case "--head": options.head = value().toLowerCase(); break;
      case "--part-chars": options.partChars = Number(value()); break;
      case "--state-dir": options.stateDir = value(); break;
      case "--remote-url": options.remoteUrl = value(); break;
      case "--private": options.private = true; break;
      case "--plugin-tool": options.pluginTool = value(); break;
      case "--full": options.full = true; break;
      case "--mark-reviewed": options.markReviewed = true; break;
      case "--conclusion": options.conclusion = value(); break;
      case "--no-new-changes": options.noNewChanges = true; break;
      case "--fetch-only": options.fetchOnly = true; break;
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
  if (!Number.isInteger(options.pr) || options.pr < 1) {
    throw new Error("--pr must be a pull request number.");
  }
  if (options.head !== undefined && !/^[0-9a-f]{7,40}$/.test(options.head)) {
    throw new Error("--head must be a commit SHA.");
  }
  if (options.markReviewed) {
    if (!options.head || options.head.length !== 40) {
      throw new Error("--mark-reviewed needs the full 40-character --head SHA.");
    }
    if (options.conclusion !== undefined && !CONCLUSIONS.has(options.conclusion)) {
      throw new Error("--conclusion must be success, failure or neutral.");
    }
  } else if (!/^[A-Za-z0-9._\/-]+$/.test(options.base ?? "") || options.base.includes("..")) {
    throw new Error("--base must be the pull request's base branch name.");
  }
  if (!Number.isFinite(options.partChars) || options.partChars < 1000) {
    throw new Error("--part-chars must be at least 1000 characters.");
  }
  options.stateDir = path.resolve(
    options.stateDir ?? process.env.MICRONAUT_REVIEW_STATE_DIR ?? path.join(os.homedir(), ".cache", "micronaut-pr-review"),
  );
  options.remoteUrl = options.remoteUrl ?? `https://github.com/${options.repo}.git`;
  return options;
}

function parseSemver(text) {
  const match = String(text ?? "").match(/^v?(\d+)\.(\d+)\.(\d+)(-SNAPSHOT)?$/);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), text: `${match[1]}.${match[2]}.${match[3]}` } : undefined;
}

/** The newest final release from `git ls-remote --tags` output (v1.2.3 or 1.2.3; prereleases are not final). */
export function latestRelease(lsRemoteTags) {
  let latest;
  for (const line of String(lsRemoteTags ?? "").split("\n")) {
    const tag = line.match(/refs\/tags\/(\S+)$/)?.[1];
    const version = tag && !tag.endsWith("-SNAPSHOT") ? parseSemver(tag) : undefined;
    if (version && (!latest || version.major - latest.major || version.minor - latest.minor || version.patch - latest.patch) > 0) {
      latest = version;
    }
  }
  return latest;
}

/** `type:` labels each kind of base branch can take under SemVer. */
export const TYPES_BY_TARGET = {
  patch: ["type: bug", "type: regression", "type: improvement", "type: docs", "type: dependency-upgrade", "type: task"],
  minor: ["type: bug", "type: regression", "type: improvement", "type: docs", "type: dependency-upgrade", "type: task", "type: enhancement"],
  major: ["type: bug", "type: regression", "type: improvement", "type: docs", "type: dependency-upgrade", "type: task", "type: enhancement", "type: breaking"],
};

/**
 * What release the pull request's base branch builds, from its projectVersion and the latest
 * final release: the next `patch`, the next `minor`, the next `major`, `unreleased` (nothing
 * released yet, so it takes what a major takes), or `other` (an older line, or a version this
 * cannot place). `allowedTypes` are the `type:` labels that fit that release.
 */
export function classifyTarget(baseVersion, latest) {
  const version = parseSemver(baseVersion);
  if (!version) return { kind: "other", allowedTypes: null };
  if (!latest) return { kind: "unreleased", allowedTypes: TYPES_BY_TARGET.major };
  let kind = "other";
  if (version.major === latest.major && version.minor === latest.minor && version.patch === latest.patch + 1) kind = "patch";
  else if (version.major === latest.major && version.minor === latest.minor + 1 && version.patch === 0) kind = "minor";
  else if (version.major === latest.major + 1 && version.minor === 0 && version.patch === 0) kind = "major";
  return { kind, allowedTypes: TYPES_BY_TARGET[kind] ?? null };
}

/** Sorts a changed path into the review areas the findings use. */
export function classifyPath(filePath) {
  if (EXCLUDED_PATH_PATTERNS.some((pattern) => pattern.test(filePath))) return "generated";
  if (/^\.github\//.test(filePath)) return "ci";
  if (/(^|\/)src\/(test|it|testFixtures|[a-zA-Z]*[Tt]est)\//.test(filePath) || /(^|\/)test-suite[^/]*\//.test(filePath)) return "tests";
  if (/(^|\/)src\/main\/docs\//.test(filePath) || /\.(adoc|md)$/.test(filePath)) return "docs";
  if (/\.gradle(\.kts)?$/.test(filePath) || /(^|\/)gradle\//.test(filePath) || /(^|\/)gradle\.properties$/.test(filePath) || /(^|\/)buildSrc\//.test(filePath)) return "build";
  if (/(^|\/)src\/main\//.test(filePath)) return "main";
  return "other";
}

function stateFile(options) {
  return path.join(options.stateDir, "reviewed", `${options.repo.replace("/", "__")}__${options.pr}.json`);
}

async function readReviewState(options) {
  if (options.reviewState) return options.reviewState;
  try {
    const record = JSON.parse(await readFile(stateFile(options), "utf8"));
    return {
      head: typeof record.head === "string" ? record.head : undefined,
      conclusion: CONCLUSIONS.has(record.conclusion) ? record.conclusion : undefined,
      reviews: Number.isInteger(record.reviews) && record.reviews > 0 ? record.reviews : record.head ? 1 : 0,
    };
  } catch {
    return { head: undefined, conclusion: undefined, reviews: 0 };
  }
}

async function readReviewedHead(options) {
  return (await readReviewState(options)).head;
}

async function writeJsonAtomically(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, file);
}

async function git(gitDir, args, { allowFailure = false } = {}) {
  try {
    const { stdout } = await run("git", ["--git-dir", gitDir, ...args], {
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...privateGitEnv },
    });
    return stdout;
  } catch (error) {
    if (allowFailure) return undefined;
    throw new Error(`git ${args.join(" ")} failed: ${error.stderr?.toString().trim() || error.message}`);
  }
}

async function ensureMirror(options) {
  const gitDir = path.join(options.stateDir, "repos", `${options.repo}.git`);
  if (!existsSync(path.join(gitDir, "HEAD"))) {
    await mkdir(gitDir, { recursive: true });
    await run("git", ["init", "--bare", "--quiet", gitDir]);
    await git(gitDir, ["remote", "add", "origin", options.remoteUrl]);
    if (options.privateMirror) {
      // Every object is already in the plugin's mirror: borrow them instead of copying.
      await writeFile(path.join(gitDir, "objects", "info", "alternates"), `${path.join(options.privateMirror, "objects")}\n`, "utf8");
    } else {
      await git(gitDir, ["config", "remote.origin.promisor", "true"]);
      await git(gitDir, ["config", "remote.origin.partialclonefilter", "blob:none"]);
    }
  }
  return gitDir;
}

export function findPluginTool(skillsDirectory = path.resolve(here, "../..")) {
  const names = existsSync(skillsDirectory) ? readdirSync(skillsDirectory) : [];
  const candidates = names.filter((name) => name === "paperclip-plugin-tools" || name.startsWith("paperclip-plugin-tools--")).sort();
  for (const name of candidates) {
    const file = path.join(skillsDirectory, name, "scripts", "plugin-tool.mjs");
    if (existsSync(file)) return file;
  }
  throw new Error(`No paperclip-plugin-tools skill next to this one in ${skillsDirectory}. Pass --plugin-tool <path>.`);
}

/** Git environment that lets this script read the plugin's mirror, which another user may own. */
export function privateMirrorGitEnvironment(mirrorPath) {
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: mirrorPath };
}

async function callPluginTool(options, tool, params, call) {
  const pluginTool = options.pluginTool ?? findPluginTool();
  let stdout;
  try {
    ({ stdout } = await call(process.execPath, [
      pluginTool, "call", `paperclip-github-plugin:${tool}`, "--params", JSON.stringify(params),
    ], { maxBuffer: 16 * 1024 * 1024 }));
  } catch (error) {
    stdout = error.stdout;
  }
  let payload;
  try { payload = JSON.parse(String(stdout ?? "")); } catch { payload = undefined; }
  const data = payload?.result?.data;
  if (!data || typeof data !== "object") {
    const reason = payload?.result?.error ?? payload?.error ?? "no data in the answer";
    throw new Error(`${tool} failed for ${options.repo}: ${typeof reason === "string" ? reason : JSON.stringify(reason)}`);
  }
  return data;
}

/**
 * Asks the GitHub plugin to bring its mirror of a private repository up to date and returns the
 * mirror's path. The plugin fetches with its own token; this script never sees one.
 */
export async function syncPrivateMirror(options, call = run, { timeoutMs = PRIVATE_MIRROR_TIMEOUT_MS, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const state = await callPluginTool(options, "sync_private_mirror", { repository: options.repo, waitSeconds: 20 }, call);
    if (state.status === "ready" && typeof state.mirrorPath === "string" && path.isAbsolute(state.mirrorPath)) {
      return state.mirrorPath;
    }
    if (state.status === "failed" || state.status !== "syncing") {
      throw new Error(`sync_private_mirror failed for ${options.repo}: ${state.error ?? `status ${state.status}`}`);
    }
    if (now() >= deadline) {
      throw new Error(`sync_private_mirror for ${options.repo} was still syncing after ${Math.round(timeoutMs / 60000)} minutes`);
    }
  }
}

/**
 * The review state from the App's own reviews on GitHub, for runs that keep nothing between them:
 * the commit of the latest one, how many there are, and the verdict of the latest one.
 */
export function reviewStateFromOwnReviews(ownReviews) {
  const reviews = (Array.isArray(ownReviews) ? ownReviews : []).filter((review) => typeof review?.commitId === "string");
  const latest = reviews.at(-1);
  const conclusion = latest?.state === "APPROVED" ? "success" : latest?.state === "CHANGES_REQUESTED" ? "failure" : latest ? "neutral" : undefined;
  return { head: latest?.commitId?.toLowerCase(), reviews: reviews.length, ...(conclusion ? { conclusion } : {}) };
}

export async function fetchOwnReviewState(options, call = run) {
  const data = await callPluginTool(options, "get_pull_request", { repository: options.repo, pullRequestNumber: options.pr }, call);
  return reviewStateFromOwnReviews(data.pullRequest?.ownReviews);
}

async function fetchRefs(gitDir, options) {
  const refspecs = [
    `+refs/pull/${options.pr}/head:refs/pr/${options.pr}`,
    `+refs/heads/${options.base}:refs/base/${options.base}`,
  ];
  let lastError;
  // Two runs can fetch into one mirror at once; a ref lock conflict clears on a retry.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await git(gitDir, ["fetch", "--quiet", "--no-tags", ...(options.privateMirror ? [] : ["--filter=blob:none"]), "origin", ...refspecs]);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

function parseNumstat(output) {
  return output.split("\0").filter(Boolean).reduce((files, record) => {
    const [additions, deletions, filePath] = record.split("\t");
    if (filePath === undefined) return files;
    files.push({
      path: filePath,
      additions: additions === "-" ? null : Number(additions),
      deletions: deletions === "-" ? null : Number(deletions),
    });
    return files;
  }, []);
}

/**
 * Picks the diff range: the change since the last reviewed commit when that commit is an ancestor.
 * When the base branch was merged in since, the diff starts from the last reviewed commit merged
 * with the base the pull request now builds on, so the base branch's own changes drop out and only
 * the author's new work is left.
 */
async function chooseRange(gitDir, options, head, mergeBase) {
  const reviewed = options.full ? undefined : await readReviewedHead(options);
  if (!reviewed) return { mode: "full", from: mergeBase };
  const isAncestor = (await git(gitDir, ["merge-base", "--is-ancestor", reviewed, head], { allowFailure: true })) !== undefined;
  if (!isAncestor) return { mode: "full", from: mergeBase, note: "the last reviewed commit is no longer in the branch (force push)" };
  const merges = (await git(gitDir, ["rev-list", "--merges", `${reviewed}..${head}`])).trim();
  if (!merges) return { mode: "incremental", from: reviewed };
  const alreadyMerged = (await git(gitDir, ["merge-base", "--is-ancestor", mergeBase, reviewed], { allowFailure: true })) !== undefined;
  if (alreadyMerged) return { mode: "incremental", from: reviewed };
  const tree = (await git(gitDir, ["merge-tree", "--write-tree", "--no-messages", reviewed, mergeBase], { allowFailure: true }))?.trim().split("\n")[0];
  if (!tree || !/^[0-9a-f]{40,64}$/.test(tree)) {
    return { mode: "full", from: mergeBase, note: "the base branch merged in since the last review conflicts with the reviewed commit" };
  }
  return { mode: "incremental", from: tree, note: "the base branch was merged in since the last review; its changes are left out" };
}

/**
 * Whether the pull request's patch against its base (what GitHub shows, three-dot) is byte for
 * byte the same at `head` as it was at the last reviewed commit.
 */
async function samePullRequestPatch(gitDir, options, reviewed, head, mergeBase) {
  if (!reviewed) return false;
  const reviewedBase = (await git(gitDir, ["merge-base", `refs/base/${options.base}`, reviewed], { allowFailure: true }))?.trim();
  if (!reviewedBase) return false;
  const patch = (from, to) => git(gitDir, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "--unified=3", from, to]);
  return (await patch(reviewedBase, reviewed)) === (await patch(mergeBase, head));
}

/**
 * Splits a unified diff into parts of at most `maxChars`, only between files, so each part holds
 * whole files. A single file larger than `maxChars` becomes a part of its own.
 */
export function splitDiff(diff, maxChars) {
  if (diff.length <= maxChars) return diff ? [diff] : [];
  const files = diff.split(/(?=^diff --git )/m).filter(Boolean);
  const parts = [];
  let current = "";
  for (const file of files) {
    if (current && current.length + file.length > maxChars) {
      parts.push(current);
      current = "";
    }
    current += file;
  }
  if (current) parts.push(current);
  return parts;
}

async function checkoutTree(gitDir, commit, directory) {
  await mkdir(directory, { recursive: true });
  const index = `${directory}.index`;
  // read-tree -u fetches the missing blobs in one batch; checkout-index would fetch them one by one.
  await run("git", ["--git-dir", gitDir, "--work-tree", directory, "read-tree", "-u", "--reset", commit], {
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_INDEX_FILE: index, ...privateGitEnv },
  });
  return directory;
}

/**
 * Fetches another pull request (such as the same fix for another release branch) and its base, and
 * writes its whole diff, so it can be compared with the one under review. Nothing is recorded.
 */
export async function fetchPullRequest(options) {
  const gitDir = await ensureMirror(options);
  await fetchRefs(gitDir, options);
  const head = (await git(gitDir, ["rev-parse", `refs/pr/${options.pr}`])).trim();
  const mergeBase = (await git(gitDir, ["merge-base", `refs/base/${options.base}`, head])).trim();
  const diff = await git(gitDir, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "--unified=3", mergeBase, head]);
  const outDir = path.join(options.stateDir, "out");
  await mkdir(outDir, { recursive: true });
  const diffPath = path.join(outDir, `${options.repo.replace("/", "__")}__${options.pr}__${head.slice(0, 12)}.sibling.diff`);
  await writeFile(diffPath, diff, "utf8");
  return {
    status: "fetched",
    repository: options.repo,
    pullRequest: options.pr,
    baseBranch: options.base,
    head,
    mergeBase,
    diffPath,
  };
}

export async function prepareReviewContext(options) {
  const gitDir = await ensureMirror(options);
  await fetchRefs(gitDir, options);
  const head = (await git(gitDir, ["rev-parse", `refs/pr/${options.pr}`])).trim();
  const base = {
    repository: options.repo,
    pullRequest: options.pr,
    baseBranch: options.base,
    head,
  };
  if (options.head && !head.startsWith(options.head)) {
    return { status: "stale", ...base, requestedHead: options.head };
  }
  const state = await readReviewState(options);
  if (!options.full && state.head === head) {
    return { status: "already_reviewed", ...base };
  }
  if (!options.full && state.reviews >= MAX_REVIEWS_PER_PULL_REQUEST) {
    return { status: "budget_used", ...base, reviews: state.reviews, previousConclusion: state.conclusion ?? null };
  }

  const mergeBase = (await git(gitDir, ["merge-base", `refs/base/${options.base}`, head])).trim();
  let range = await chooseRange(gitDir, options, head, mergeBase);
  const changedFiles = async (from) => parseNumstat(await git(gitDir, ["diff", "--numstat", "-z", "--no-renames", from, head]))
    .map((file) => ({ ...file, area: classifyPath(file.path) }));
  let files = await changedFiles(range.from);
  if (range.mode === "incremental" && files.length === 0) {
    // Nothing new, but a base branch merged in can still shift the pull request's own patch
    // (hunk headers, context). The review policy carries a review over only to a byte-identical
    // patch, so skip only then; otherwise review the whole pull request again.
    if (await samePullRequestPatch(gitDir, options, state.head, head, mergeBase)) {
      return { status: "no_new_changes", ...base, from: range.from, previousConclusion: state.conclusion ?? null, reviews: state.reviews };
    }
    range = { mode: "full", from: mergeBase, note: "the base branch merged in since the last review changed this pull request's own patch" };
    files = await changedFiles(range.from);
  }
  const excludedPaths = files.filter((file) => file.area === "generated").map((file) => file.path);

  const diff = excludedPaths.length === files.length
    ? ""
    : await git(gitDir, [
      "diff", "--no-color", "--no-ext-diff", "--no-renames", "--unified=3", range.from, head,
      "--", ".", ...excludedPaths.map((excluded) => `:(exclude,literal)${excluded}`),
    ]);

  const outDir = path.join(options.stateDir, "out");
  await mkdir(outDir, { recursive: true });
  const stem = `${options.repo.replace("/", "__")}__${options.pr}__${head.slice(0, 12)}`;
  const diffPath = path.join(outDir, `${stem}.diff`);
  await writeFile(diffPath, diff, "utf8");
  const parts = splitDiff(diff, options.partChars);
  const diffParts = [];
  if (parts.length > 1) {
    for (const [index, part] of parts.entries()) {
      const partPath = path.join(outDir, `${stem}.part${index + 1}.diff`);
      await writeFile(partPath, part, "utf8");
      diffParts.push(partPath);
    }
  }

  let agentsMdPath;
  const agentsMd = await git(gitDir, ["show", `${head}:AGENTS.md`], { allowFailure: true });
  if (agentsMd) {
    agentsMdPath = path.join(outDir, `${stem}.AGENTS.md`);
    await writeFile(agentsMdPath, agentsMd.slice(0, AGENTS_MD_MAX_CHARS), "utf8");
  }

  let treePath;
  if (options.private) {
    // Outside this script nothing can fetch a missing blob, so the head is checked out in full
    // (one batched fetch) for reading and searching with ordinary tools.
    treePath = await checkoutTree(gitDir, head, path.join(options.stateDir, "tree", stem));
  }

  const tags = await git(gitDir, ["ls-remote", "--tags", "--refs", "origin"], { allowFailure: true });
  const baseProperties = await git(gitDir, ["show", `refs/base/${options.base}:gradle.properties`], { allowFailure: true });
  const baseVersion = String(baseProperties ?? "").match(/^projectVersion\s*=\s*(\S+)\s*$/m)?.[1] ?? null;
  const latest = tags === undefined ? undefined : latestRelease(tags);
  const target = {
    baseBranch: options.base,
    projectVersion: baseVersion,
    latestRelease: latest?.text ?? null,
    ...(tags === undefined ? { kind: "other", allowedTypes: null, note: "the release tags could not be read" } : classifyTarget(baseVersion, latest)),
  };

  const areas = {};
  for (const file of files) {
    const entry = areas[file.area] ?? { files: 0, additions: 0, deletions: 0 };
    entry.files += 1;
    entry.additions += file.additions ?? 0;
    entry.deletions += file.deletions ?? 0;
    areas[file.area] = entry;
  }

  return {
    status: "ready",
    ...base,
    mergeBase,
    mirror: gitDir,
    ...(treePath ? { tree: treePath } : {}),
    mode: range.mode,
    reviews: state.reviews,
    from: range.from,
    ...(range.note ? { note: range.note } : {}),
    target,
    files,
    areas,
    diffPath,
    diffChars: diff.length,
    ...(diffParts.length > 0 ? { diffParts } : {}),
    ...(agentsMdPath ? { agentsMdPath } : {}),
  };
}

/**
 * Records the reviewed head and the check's conclusion. A commit that brought no new changes keeps
 * the review count; every other one adds a review toward the pull request's budget.
 */
export async function markReviewed(options) {
  const state = await readReviewState(options);
  const reviews = options.noNewChanges ? state.reviews : state.reviews + 1;
  const conclusion = options.conclusion ?? state.conclusion;
  await writeJsonAtomically(stateFile(options), {
    head: options.head,
    reviewedAt: new Date().toISOString(),
    reviews,
    ...(conclusion ? { conclusion } : {}),
  });
  return { status: "marked", repository: options.repo, pullRequest: options.pr, head: options.head, reviews };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (options.private && options.markReviewed) {
    process.stderr.write("--mark-reviewed has nothing to record with --private: the App's review on GitHub is the record.\n");
    process.exit(2);
  }
  if (options.private) {
    options.privateMirror = await syncPrivateMirror(options);
    options.remoteUrl = options.privateMirror;
    privateGitEnv = privateMirrorGitEnvironment(options.privateMirror);
    if (!options.fetchOnly) options.reviewState = await fetchOwnReviewState(options);
  }
  const result = options.markReviewed
    ? await markReviewed(options)
    : options.fetchOnly ? await fetchPullRequest(options) : await prepareReviewContext(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1]?.endsWith("review-context.mjs")) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}
