#!/usr/bin/env node
// Local working copies for agent branches, with no GitHub token: `checkout` makes a blobless clone
// of the public repository at a cliponaut/* branch (or at its base when the branch is new), and `files` turns the worktree's changes into the exact parameters of the GitHub plugin's
// push_branch_files tool. The plugin then commits them as the Cliponaut App.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const run = promisify(execFile);

export const AGENT_BRANCH_PREFIX = "cliponaut/";
export const MAX_FILES = 50;
export const MAX_FILE_BYTES = 1024 * 1024;
const FORBIDDEN_PREFIXES = [".github/workflows/", ".github/actions/"];

const USAGE = `Usage:
  agent-branch.mjs checkout --repo owner/repo --branch cliponaut/<name> [--base <branch>] --dir <worktree>
  agent-branch.mjs files --dir <worktree> --repo owner/repo --branch cliponaut/<name> --message <text> --out <params.json>
                   [--base <branch>]
  agent-branch.mjs merge --dir <worktree> --repo owner/repo --branch cliponaut/<name> --base <pull request base>

checkout prints {"dir","branch","exists","headSha","base","baseSha"}. When the branch exists the
worktree is at its head; otherwise at the head of --base, which is then required.
files writes the push_branch_files parameters for every change since the checkout (expectedHeadSha
set when the branch exists, baseBranch when it does not) and prints a summary.
merge merges --base into the checked-out branch without committing and prints the conflicted
files; after you resolve them, files writes a merge push (mergeBranch, every file the branch
changes against the base).

Options:
  --remote-url <url>   Clone source (default: https://github.com/<repo>.git)`;

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = () => {
      const next = rest[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--repo": options.repo = value().toLowerCase(); break;
      case "--branch": options.branch = value(); break;
      case "--base": options.base = value(); break;
      case "--dir": options.dir = path.resolve(value()); break;
      case "--message": options.message = value(); break;
      case "--out": options.out = path.resolve(value()); break;
      case "--remote-url": options.remoteUrl = value(); break;
      case "--help": case "-h": options.help = true; break;
      default: throw new Error(`Unknown option ${arg}.\n\n${USAGE}`);
    }
  }
  if (options.help || !["checkout", "files", "merge"].includes(command)) {
    if (!options.help) throw new Error(USAGE);
    return options;
  }
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(options.repo ?? "")) throw new Error("--repo must be owner/repo.");
  options.branch = assertAgentBranch(options.branch ?? "");
  if (!options.dir) throw new Error("--dir is required.");
  if (options.base !== undefined && !/^[A-Za-z0-9._/-]+$/.test(options.base)) throw new Error("--base is not a branch name.");
  if (command === "merge" && !options.base) throw new Error("--base is required.");
  if (command === "files") {
    if (!options.message?.trim()) throw new Error("--message is required.");
    if (!options.out) throw new Error("--out is required.");
  }
  options.remoteUrl = options.remoteUrl ?? `https://github.com/${options.repo}.git`;
  return options;
}

/** The same rule the plugin applies: a branch under cliponaut/ with a safe name. */
export function assertAgentBranch(branch) {
  const name = String(branch).trim().replace(/^refs\/heads\//, "");
  if (!name.startsWith(AGENT_BRANCH_PREFIX) || name === AGENT_BRANCH_PREFIX || !/^[A-Za-z0-9._/-]+$/.test(name)
    || name.includes("..") || name.endsWith("/") || name.endsWith(".lock")) {
    throw new Error(`--branch must be a branch under ${AGENT_BRANCH_PREFIX}, such as ${AGENT_BRANCH_PREFIX}issue-123.`);
  }
  return name;
}

async function git(args, { cwd, allowFailure = false } = {}) {
  try {
    const { stdout } = await run("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    if (allowFailure) return undefined;
    throw new Error(`git ${args.join(" ")} failed: ${error.stderr?.toString().trim() || error.message}`);
  }
}

async function remoteHead(remoteUrl, branch) {
  const out = await git(["ls-remote", "--heads", remoteUrl, `refs/heads/${branch}`]);
  return out.trim().split(/\s+/)[0] || undefined;
}

const stateFile = (dir) => path.join(dir, ".git", "agent-branch.json");

export async function checkout(options) {
  if (existsSync(options.dir)) throw new Error(`${options.dir} already exists; use a new directory.`);
  const headSha = await remoteHead(options.remoteUrl, options.branch);
  if (!headSha && !options.base) throw new Error(`${options.branch} does not exist yet; give --base to start it from a branch.`);
  const startRef = headSha ? options.branch : options.base;
  const startSha = headSha ?? await remoteHead(options.remoteUrl, options.base);
  if (!startSha) throw new Error(`Branch ${startRef} does not exist.`);
  // A blobless single-branch clone: history and trees now, file contents only as they are read.
  await git(["clone", "--quiet", "--no-checkout", "--filter=blob:none", "--no-tags", "--single-branch", "--branch", startRef, options.remoteUrl, options.dir]);
  await git(["-C", options.dir, "checkout", "--quiet", "--detach", startSha]);
  const state = { repo: options.repo, branch: options.branch, exists: Boolean(headSha), headSha: headSha ?? null, base: headSha ? null : options.base, baseSha: startSha };
  await writeFile(stateFile(options.dir), `${JSON.stringify(state, null, 2)}\n`);
  return { dir: options.dir, ...state };
}

/** Parses `git diff --cached --name-status -z` output into {status, path} entries. */
export function parseNameStatus(output) {
  const parts = output.split("\0").filter((part) => part !== "");
  const entries = [];
  for (let index = 0; index < parts.length; index += 2) {
    entries.push({ status: parts[index][0], path: parts[index + 1] });
  }
  return entries;
}

export function checkPath(file) {
  if (FORBIDDEN_PREFIXES.some((prefix) => file.toLowerCase().startsWith(prefix))) {
    throw new Error(`${file} is under ${FORBIDDEN_PREFIXES.join(" or ")}, which agents may not change. Revert it.`);
  }
}

async function readState(options) {
  const state = JSON.parse(await readFile(stateFile(options.dir), "utf8"));
  if (state.repo !== options.repo || state.branch !== options.branch) {
    throw new Error(`${options.dir} was checked out for ${state.repo} ${state.branch}, not ${options.repo} ${options.branch}.`);
  }
  return state;
}

const CONFLICT_MARKER = /^(<{7}|>{7})( |$)|^={7}$/m;

/**
 * Merges the pull request's base into the checked-out branch, without committing: the plugin
 * makes the merge commit. Prints the conflicted files, which you resolve before `files`.
 */
export async function merge(options) {
  const state = await readState(options);
  if (!state.exists) throw new Error(`${state.branch} does not exist on GitHub yet; there is nothing to merge into.`);
  if (state.mergeBranch) throw new Error(`A merge of ${state.mergeBranch} is already in progress here.`);
  const status = await git(["-C", options.dir, "status", "--porcelain"]);
  if (status.trim()) throw new Error("The worktree has unpushed changes; push them or start from a new checkout.");
  await git(["-C", options.dir, "fetch", "--quiet", "--no-tags", "--filter=blob:none", "origin", `+refs/heads/${options.base}:refs/remotes/origin/${options.base}`]);
  const mergeSha = (await git(["-C", options.dir, "rev-parse", `refs/remotes/origin/${options.base}`])).trim();
  await git(["-C", options.dir, "-c", "user.name=agent", "-c", "user.email=agent@localhost", "merge", "--no-commit", "--no-ff", "--quiet", mergeSha], { allowFailure: true });
  const conflicted = (await git(["-C", options.dir, "diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
  const next = { ...state, mergeBranch: options.base, mergeSha };
  await writeFile(stateFile(options.dir), `${JSON.stringify(next, null, 2)}\n`);
  return { dir: options.dir, branch: state.branch, mergeBranch: options.base, mergeSha, conflicted };
}

export async function files(options) {
  const state = await readState(options);
  await git(["-C", options.dir, "add", "--all"]);
  // A merge push carries every file the branch changes against the merged base, since the plugin
  // starts the merge commit from the base's tree.
  const against = state.mergeSha ?? state.baseSha;
  const changes = parseNameStatus(await git(["-C", options.dir, "diff", "--cached", "--no-renames", "--name-status", "-z", against]));
  if (changes.length === 0) throw new Error(state.mergeSha ? "The merged branch is the same as the base." : "Nothing changed since the checkout.");
  if (changes.length > MAX_FILES) throw new Error(`${changes.length} files changed; push_branch_files takes at most ${MAX_FILES}. Split the change.`);
  const binary = new Set((await git(["-C", options.dir, "diff", "--cached", "--no-renames", "--numstat", "-z", against]))
    .split("\0").filter((entry) => entry.startsWith("-\t-\t")).map((entry) => entry.slice(4)));
  const result = [];
  for (const change of changes) {
    checkPath(change.path);
    if (change.status === "D") {
      result.push({ path: change.path, delete: true });
      continue;
    }
    if (binary.has(change.path)) throw new Error(`${change.path} is binary; push_branch_files takes text files only.`);
    const content = await readFile(path.join(options.dir, change.path));
    if (content.length > MAX_FILE_BYTES) throw new Error(`${change.path} is larger than ${MAX_FILE_BYTES} bytes.`);
    const text = content.toString("utf8");
    if (Buffer.compare(Buffer.from(text, "utf8"), content) !== 0) throw new Error(`${change.path} is not UTF-8 text.`);
    if (state.mergeSha && CONFLICT_MARKER.test(text)) throw new Error(`${change.path} still has conflict markers; resolve it first.`);
    result.push({ path: change.path, content: text });
  }
  const params = {
    repository: options.repo,
    branch: options.branch,
    message: options.message.trim(),
    files: result,
    ...(state.exists ? { expectedHeadSha: state.headSha } : { baseBranch: state.base }),
    ...(state.mergeBranch ? { mergeBranch: state.mergeBranch } : {}),
  };
  await writeFile(options.out, `${JSON.stringify(params, null, 2)}\n`);
  return { out: options.out, branch: options.branch, files: result.map((file) => `${file.delete ? "D" : "M"} ${file.path}`) };
}

/** After a successful push the worktree's base is the new head, so the next `files` sends only new changes. */
export async function markPushed(dir, commitSha) {
  const state = JSON.parse(await readFile(stateFile(dir), "utf8"));
  await git(["-C", dir, "fetch", "--quiet", "--no-tags", "--filter=blob:none", "origin", `+refs/heads/${state.branch}:refs/remotes/origin/${state.branch}`]);
  const fetched = (await git(["-C", dir, "rev-parse", `refs/remotes/origin/${state.branch}`])).trim();
  if (fetched !== commitSha) throw new Error(`${state.branch} is at ${fetched} on GitHub, not ${commitSha}.`);
  await git(["-C", dir, "reset", "--quiet", "--mixed", commitSha]);
  const { mergeBranch: _mergeBranch, mergeSha: _mergeSha, ...rest } = state;
  const next = { ...rest, exists: true, headSha: commitSha, base: null, baseSha: commitSha };
  await writeFile(stateFile(dir), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

async function main() {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "pushed") {
      const dirIndex = argv.indexOf("--dir");
      const shaIndex = argv.indexOf("--commit");
      const commit = argv[shaIndex + 1] ?? "";
      if (dirIndex < 0 || shaIndex < 0 || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("Usage: agent-branch.mjs pushed --dir <worktree> --commit <sha from push_branch_files>");
      console.log(JSON.stringify(await markPushed(path.resolve(argv[dirIndex + 1]), commit), null, 2));
      return;
    }
    const options = parseArgs(argv);
    if (options.help) {
      console.log(USAGE);
      return;
    }
    const command = { checkout, files, merge }[options.command];
    const output = await command(options);
    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  await main();
}
