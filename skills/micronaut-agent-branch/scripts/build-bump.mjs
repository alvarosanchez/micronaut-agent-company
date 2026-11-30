#!/usr/bin/env node
// One-off campaign: moves public micronaut-projects repositories to a micronaut-build release by changing only the
// `io.micronaut.build.shared.settings` version in their root settings file. Each repository gets one pull request
// from cliponaut/micronaut-build-<version> to its default branch, opened through the GitHub plugin's tools, so it
// comes from the Cliponaut App. No model reads the repositories: the rules below decide. Repositories that already
// have the branch, are on the version or later, or are on a micronaut-build older than 8 are left alone, so running
// it again continues where it stopped.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export const PLUGIN_ID = "io.micronaut.build.shared.settings";
export const SETTINGS_FILES = ["settings.gradle", "settings.gradle.kts"];
export const CHECKSTYLE_FILE = "config/checkstyle/checkstyle.xml";

/**
 * Checkstyle 13.11, which micronaut-build 8.2 brings, no longer has the JavadocStyle check, so a configuration that
 * still names it fails to load. Returns the configuration without it, or undefined when there is nothing to remove.
 */
export function dropRemovedChecks(content) {
  const updated = content
    .replace(/^[ \t]*<module\s+name="JavadocStyle"\s*\/>[ \t]*\r?\n/gm, "")
    .replace(/^[ \t]*<module\s+name="JavadocStyle"\s*>[\s\S]*?<\/module>[ \t]*\r?\n/gm, "");
  return updated === content ? undefined : updated;
}
const GITHUB_HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "cliponaut-engineer" };

const USAGE = `Usage:
  build-bump.mjs --version X.Y.Z --repos micronaut-projects/<name>[,...] [--dry-run] [--plugin-tool <path>]

For each repository, reads the root settings file of its default branch and, when it applies
${PLUGIN_ID} at a version from 8 up to but below --version, pushes the one-line change to
cliponaut/micronaut-build-<version> and opens a pull request to the default branch. Prints one JSON
line per repository and a summary.`;

export function parseArgs(argv) {
  const options = { repos: [], dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value.\n\n${USAGE}`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--version": options.version = value(); break;
      case "--repos": options.repos.push(...value().split(",").map((repo) => repo.trim().toLowerCase()).filter(Boolean)); break;
      case "--dry-run": options.dryRun = true; break;
      case "--plugin-tool": options.pluginTool = value(); break;
      case "--help": case "-h": options.help = true; break;
      default: throw new Error(`Unknown option ${arg}.\n\n${USAGE}`);
    }
  }
  if (options.help) return options;
  if (!/^\d+\.\d+\.\d+$/.test(options.version ?? "")) throw new Error("--version must be X.Y.Z.");
  if (options.repos.length === 0 || options.repos.length > 40) throw new Error("--repos must name 1 to 40 repositories.");
  for (const repo of options.repos) {
    if (!/^micronaut-projects\/[a-z0-9_.-]+$/.test(repo)) throw new Error(`${repo}: --repos must be micronaut-projects/<name>.`);
  }
  return options;
}

export function compareVersions(left, right) {
  const a = left.split(/[.-]/);
  const b = right.split(/[.-]/);
  for (let index = 0; index < 3; index += 1) {
    const difference = Number(a[index] ?? 0) - Number(b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  // 8.0.0-M18 comes before 8.0.0.
  return Math.sign((a.length > 3 ? 0 : 1) - (b.length > 3 ? 0 : 1));
}

/** The settings file with the plugin's version replaced, or why it is left alone. */
export function bumpSettings(content, version) {
  const pattern = new RegExp(`(id\\s*\\(?\\s*["']${PLUGIN_ID.replace(/\./g, "\\.")}["']\\s*\\)?\\s+version\\s*\\(?\\s*["'])([^"']+)(["'])`, "g");
  const matches = [...content.matchAll(pattern)];
  if (matches.length !== 1) return { reason: matches.length === 0 ? "plugin not applied" : "plugin applied more than once" };
  const current = matches[0][2];
  if (!/^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(current)) return { reason: `version ${current} not a literal` };
  if (Number(current.split(".")[0]) < 8) return { current, reason: `legacy ${current}` };
  if (compareVersions(current, version) >= 0) return { current, reason: `already ${current}` };
  return { current, content: content.replace(pattern, (_, before, _old, after) => `${before}${version}${after}`) };
}

export function pullRequestBody(current, version) {
  return [
    "## What changed",
    "",
    `- Updates micronaut-build (\`${PLUGIN_ID}\`) from ${current} to ${version}.`,
    "- Removes the `JavadocStyle` check from the Checkstyle configuration when it is there: Checkstyle 13.11, which this micronaut-build version brings, no longer has it, and the configuration fails to load with it. micronaut-project-template drops it too.",
    "",
    "## Why",
    "",
    `micronaut-build ${version} excludes the CI tooling synced from micronaut-project-template (\`.github/**\`) from Sonar analysis, which the \"Update common files\" pull requests need to pass the quality gate. It also brings the current Checkstyle, Error Prone, NullAway and Spotless versions, so CI on this pull request may show new findings to fix here.`,
    "",
    "## How to test",
    "",
    "CI on this pull request.",
    "",
    "## Checklist",
    "",
    "- [x] Tests not needed: build tooling version only",
    "- [x] Documentation not needed: no user-visible change",
    "- [x] Targets the default branch",
    "",
    "## Review declaration",
    "",
    "| Field                       | Value           |",
    "|-----------------------------|-----------------|",
    "| **AI use**                  | agent-generated |",
    "| **AI tool**                 | Claude Code     |",
    "| **Risk tier**               | T2              |",
    "| **API or behaviour change** | no              |",
  ].join("\n");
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

let pluginTool;

async function tool(name, params) {
  pluginTool ??= findPluginTool();
  const { stdout } = await run(process.execPath, [pluginTool, "call", `paperclip-github-plugin:${name}`, "--params", JSON.stringify(params)], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, { headers: GITHUB_HEADERS });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

/** Reads what the bump needs from public GitHub: the default branch, its settings file and whether the branch exists. */
export async function readRepository(repository, branch, fetchImpl = fetch) {
  const info = await fetchJson(`https://api.github.com/repos/${repository}`, fetchImpl);
  if (info.archived || info.private) return { reason: info.archived ? "archived" : "private" };
  const base = info.default_branch;
  const exists = await fetchImpl(`https://api.github.com/repos/${repository}/branches/${encodeURIComponent(branch)}`, { headers: GITHUB_HEADERS });
  if (exists.ok) return { base, reason: `branch ${branch} exists` };
  if (exists.status !== 404) throw new Error(`branch lookup answered ${exists.status}`);
  for (const file of SETTINGS_FILES) {
    const response = await fetchImpl(`https://raw.githubusercontent.com/${repository}/${encodeURIComponent(base)}/${file}`, { headers: GITHUB_HEADERS });
    if (response.ok) {
      const content = await response.text();
      const checkstyle = await fetchImpl(`https://raw.githubusercontent.com/${repository}/${encodeURIComponent(base)}/${CHECKSTYLE_FILE}`, { headers: GITHUB_HEADERS });
      if (!checkstyle.ok && checkstyle.status !== 404) throw new Error(`${CHECKSTYLE_FILE} answered ${checkstyle.status}`);
      return { base, file, content, checkstyle: checkstyle.ok ? await checkstyle.text() : undefined };
    }
    if (response.status !== 404) throw new Error(`${file} answered ${response.status}`);
  }
  return { base, reason: "no settings file" };
}

export async function bumpRepository(repository, options, { read = readRepository, call = tool } = {}) {
  const branch = `cliponaut/micronaut-build-${options.version}`;
  const found = await read(repository, branch);
  if (found.reason) return { repository, action: "skipped", reason: found.reason };
  const bumped = bumpSettings(found.content, options.version);
  if (bumped.reason) return { repository, action: "skipped", reason: bumped.reason };
  const files = [{ path: found.file, content: bumped.content }];
  const checkstyle = found.checkstyle === undefined ? undefined : dropRemovedChecks(found.checkstyle);
  if (checkstyle !== undefined) files.push({ path: CHECKSTYLE_FILE, content: checkstyle });
  if (options.dryRun) return { repository, action: "would-open", base: found.base, from: bumped.current, files: files.map((file) => file.path) };
  await call("push_branch_files", {
    repository, branch, baseBranch: found.base,
    message: `Update micronaut-build to ${options.version}`,
    files,
  });
  await call("create_pull_request", {
    repository, head: branch, base: found.base,
    title: `Update micronaut-build to ${options.version}`,
    body: pullRequestBody(bumped.current, options.version),
    labels: ["type: dependency-upgrade"],
  });
  return { repository, action: "opened", base: found.base, from: bumped.current, files: files.map((file) => file.path) };
}

export async function campaign(options, { bump = bumpRepository, log = (line) => console.log(line), pause = 2000 } = {}) {
  const summary = { opened: 0, wouldOpen: 0, skipped: {}, failed: 0, dryRun: options.dryRun };
  for (const repository of options.repos) {
    try {
      const result = await bump(repository, options);
      log(JSON.stringify(result));
      if (result.action === "opened") summary.opened += 1;
      else if (result.action === "would-open") summary.wouldOpen += 1;
      else summary.skipped[result.reason] = (summary.skipped[result.reason] ?? 0) + 1;
    } catch (error) {
      summary.failed += 1;
      log(JSON.stringify({ repository, action: "failed", error: String(error.stderr || error.message).slice(0, 300) }));
    }
    if (pause && !options.dryRun) await new Promise((resolve) => setTimeout(resolve, pause));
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
    if (options.pluginTool) pluginTool = path.resolve(options.pluginTool);
    else if (!options.dryRun) pluginTool = findPluginTool();
    const summary = await campaign(options);
    if (summary.failed > 0) process.exitCode = 2;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
