#!/usr/bin/env node
// One-off stale sweep: closes open issues and external pull requests in public micronaut-projects
// repositories with no activity for two years. It lists candidates with GitHub's public search (no
// token) and acts only through the GitHub plugin's tools, so every comment and closure comes from
// the Cliponaut App. No model reads the items: the rules below decide. Closed items drop out of the
// search, so running it again continues where it stopped.
//
// Anonymous requests only see public organization membership: a member who keeps it private shows as
// CONTRIBUTOR or NONE. So the maintainers come from a file (--maintainers) listing every organization
// member's login, which the board keeps outside this public repository.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const PROTECTED_LABELS = new Set(["status: acknowledged", "status: validated", "status: in progress", "closed: stale"]);
export const STALE_LABEL = "status: stale";
export const CLOSED_LABEL = "closed: stale";

export const ISSUE_COMMENT = [
  "Closing this issue because it has had no activity for over two years.",
  "",
  "If it still affects you on the latest release, please comment with the details and a maintainer will look at it again.",
  "",
  "<!-- cliponaut-steward:stale -->",
].join("\n");

export const PULL_REQUEST_COMMENT = [
  "Closing this pull request because it has had no activity for over two years. Thank you for the contribution.",
  "",
  "If you would like to continue it, please comment or open a new pull request against the current branch.",
  "",
  "<!-- cliponaut-steward:stale -->",
].join("\n");

const USAGE = `Usage:
  stale-sweep.mjs --maintainers <file> [--repo micronaut-projects/<name>] [--before YYYY-MM-DD] [--limit N] [--dry-run] [--plugin-tool <path>]

Lists open issues and pull requests not updated since --before (default: two years ago) and, unless
--dry-run, comments, labels "${STALE_LABEL}" and "${CLOSED_LABEL}" and closes each, at most --limit
(default 40) per run. Items anyone ever reopened are left alone; that check reads each item's events
anonymously (60 requests an hour), so a run that hits the limit stops with "rateLimited" in its summary.
--maintainers is required: a file with one GitHub login per line (blank lines and # comments ignored)
of every micronaut-projects member, private members included, and any other account whose items must
never be closed. Their items are left alone, whatever GitHub's anonymous author_association says.
--plugin-tool defaults to scripts/plugin-tool.mjs of the paperclip-plugin-tools skill installed next to
this one. Prints one JSON line per item and a summary.`;

export function parseArgs(argv, now = new Date()) {
  const twoYearsAgo = new Date(now);
  twoYearsAgo.setUTCFullYear(twoYearsAgo.getUTCFullYear() - 2);
  const options = { before: twoYearsAgo.toISOString().slice(0, 10), limit: 40, dryRun: false, repo: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value.\n\n${USAGE}`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--repo": options.repo = value().toLowerCase(); break;
      case "--before": options.before = value(); break;
      case "--limit": options.limit = Number(value()); break;
      case "--dry-run": options.dryRun = true; break;
      case "--maintainers": options.maintainers = value(); break;
      case "--plugin-tool": options.pluginTool = value(); break;
      case "--help": case "-h": options.help = true; break;
      default: throw new Error(`Unknown option ${arg}.\n\n${USAGE}`);
    }
  }
  if (!options.help && !options.maintainers) throw new Error(`--maintainers is required: anonymous GitHub data hides private organization members.\n\n${USAGE}`);
  if (options.repo && !/^micronaut-projects\/[a-z0-9_.-]+$/.test(options.repo)) throw new Error("--repo must be micronaut-projects/<name>.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.before)) throw new Error("--before must be YYYY-MM-DD.");
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 200) throw new Error("--limit must be 1 to 200.");
  return options;
}

/** Logins from a maintainers file, lowercase. Refuses an empty list, which would protect nobody. */
export function parseMaintainers(text) {
  const logins = new Set(text.split(/\r?\n/).map((line) => line.replace(/#.*/, "").trim().toLowerCase()).filter(Boolean));
  if (logins.size === 0) throw new Error("The maintainers file lists no logins.");
  return logins;
}

export function searchQuery(options, kind) {
  const scope = options.repo ? `repo:${options.repo}` : "org:micronaut-projects";
  return `${scope} is:${kind} is:open is:public archived:false updated:<${options.before}`;
}

/** Why an item is left alone, or undefined when it is stale and may be closed. */
export function skipReason(item, maintainers = new Set()) {
  if (item.state !== "open") return "not open";
  if (item.user?.type === "Bot" || /\[bot\]$/.test(item.user?.login ?? "")) return "bot author";
  if (MAINTAINER_ASSOCIATIONS.has(String(item.author_association ?? "").toUpperCase())) return "maintainer author";
  if (maintainers.has(String(item.user?.login ?? "").toLowerCase())) return "maintainer author";
  if ((item.assignees ?? []).length > 0 || item.assignee) return "assigned";
  const labels = (item.labels ?? []).map((label) => String(label.name ?? label).toLowerCase());
  const protectedLabel = labels.find((label) => PROTECTED_LABELS.has(label));
  if (protectedLabel) return `label ${protectedLabel}`;
  return undefined;
}

export function repositoryOf(item) {
  const match = /repos\/([^/]+\/[^/]+)$/.exec(item.repository_url ?? "");
  return match ? match[1].toLowerCase() : undefined;
}

/**
 * Paperclip installs each skill in a directory named after it, sometimes with a hash suffix
 * (paperclip-plugin-tools--351cbd7e9f), so the helper is found by prefix next to this skill.
 */
export function findPluginTool(skillsDirectory = path.resolve(here, "../..")) {
  const names = existsSync(skillsDirectory) ? readdirSync(skillsDirectory) : [];
  const candidates = names.filter((name) => name === "paperclip-plugin-tools" || name.startsWith("paperclip-plugin-tools--")).sort();
  for (const name of candidates) {
    const file = path.join(skillsDirectory, name, "scripts", "plugin-tool.mjs");
    if (existsSync(file)) return file;
  }
  throw new Error(`No paperclip-plugin-tools skill next to this one in ${skillsDirectory}. Pass --plugin-tool <path>.`);
}

const GITHUB_HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "cliponaut-steward" };

/** True when anyone ever reopened the item. A history too long to read counts as reopened. */
export async function wasReopened(item, fetchImpl = fetch) {
  if (item.state_reason === "reopened") return true;
  for (let page = 1; page <= 5; page += 1) {
    const response = await fetchImpl(`https://api.github.com/repos/${repositoryOf(item)}/issues/${item.number}/events?per_page=100&page=${page}`, { headers: GITHUB_HEADERS });
    if (!response.ok) {
      const error = new Error(`GitHub events answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
      error.rateLimited = response.status === 403 || response.status === 429;
      throw error;
    }
    const events = await response.json();
    if (events.some((event) => event.event === "reopened")) return true;
    if (events.length < 100) return false;
  }
  return true;
}

async function searchAll(query, fetchImpl = fetch) {
  const items = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&sort=updated&order=asc&per_page=100&page=${page}`;
    const response = await fetchImpl(url, { headers: GITHUB_HEADERS });
    if (!response.ok) throw new Error(`GitHub search answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const data = await response.json();
    items.push(...data.items);
    if (data.items.length < 100 || items.length >= data.total_count) break;
    // Unauthenticated search allows 10 requests a minute.
    await new Promise((resolve) => setTimeout(resolve, 7000));
  }
  return items;
}

let pluginTool;

async function tool(name, params) {
  pluginTool ??= findPluginTool();
  const { stdout } = await run(process.execPath, [pluginTool, "call", `paperclip-github-plugin:${name}`, "--params", JSON.stringify(params)], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export async function closeItem(item, call = tool) {
  const repository = repositoryOf(item);
  const isPullRequest = Boolean(item.pull_request);
  await call("add_issue_comment", { repository, issueNumber: item.number, body: isPullRequest ? PULL_REQUEST_COMMENT : ISSUE_COMMENT });
  if (isPullRequest) {
    await call("update_issue", { repository, issueNumber: item.number, addLabels: [STALE_LABEL, CLOSED_LABEL] });
    await call("update_pull_request", { repository, pullRequestNumber: item.number, state: "closed" });
  } else {
    await call("update_issue", { repository, issueNumber: item.number, addLabels: [STALE_LABEL, CLOSED_LABEL], state: "closed", stateReason: "not_planned" });
  }
}

export async function sweep(options, { search = searchAll, close = closeItem, reopened = wasReopened, log = (line) => console.log(line), pause = 2000 } = {}) {
  const summary = { candidates: 0, closed: 0, skipped: {}, failed: 0, remaining: 0, rateLimited: false, dryRun: options.dryRun };
  const skip = (reason) => { summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1; };
  const items = [];
  for (const kind of ["issue", "pr"]) {
    items.push(...await search(searchQuery(options, kind)));
  }
  for (const item of items) {
    const reason = skipReason(item, options.maintainerLogins);
    if (reason) {
      skip(reason);
      continue;
    }
    if (options.dryRun) {
      summary.candidates += 1;
      log(JSON.stringify({ action: "would-close", url: item.html_url, kind: item.pull_request ? "pr" : "issue", updated: item.updated_at, author: item.user?.login, title: item.title }));
      continue;
    }
    if (summary.closed + summary.failed >= options.limit || summary.rateLimited) {
      summary.candidates += 1;
      summary.remaining += 1;
      continue;
    }
    try {
      if (await reopened(item)) {
        skip("reopened");
        continue;
      }
    } catch (error) {
      summary.candidates += 1;
      if (error.rateLimited) {
        summary.rateLimited = true;
        summary.remaining += 1;
      } else {
        summary.failed += 1;
      }
      log(JSON.stringify({ action: error.rateLimited ? "rate-limited" : "failed", url: item.html_url, error: String(error.message).slice(0, 300) }));
      continue;
    }
    summary.candidates += 1;
    try {
      await close(item);
      summary.closed += 1;
      log(JSON.stringify({ action: "closed", url: item.html_url }));
    } catch (error) {
      summary.failed += 1;
      log(JSON.stringify({ action: "failed", url: item.html_url, error: String(error.stderr || error.message).slice(0, 300) }));
    }
    // Three writes per item; this keeps well under GitHub's content-creation limits.
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
  }
  log(JSON.stringify({ summary }));
  return summary;
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
      return;
    }
    options.maintainerLogins = parseMaintainers(readFileSync(options.maintainers, "utf8"));
    if (options.pluginTool) pluginTool = path.resolve(options.pluginTool);
    else if (!options.dryRun) pluginTool = findPluginTool();
    const summary = await sweep(options);
    if (summary.failed > 0) process.exitCode = 2;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
