// Imports the package into a throwaway Paperclip instance through the Paperclip API, checks the
// created agents and skills against the source, exports the company again and checks the round
// trip, including the skill scripts, which are run from the exported copy.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");
const paperclipCliPath = path.join(repoRoot, "scripts", "run-paperclip-cli.mjs");
const paperclipPackageEntrypointPath = path.join(repoRoot, "node_modules", "paperclipai", "dist", "index.js");

const ROOT_PACKAGE_FILES = [".paperclip.yaml", "COMPANY.md", "README.md"];
const ROOT_PACKAGE_DIRS = ["agents", "skills"];
const PAPERCLIP_AGENT_ICONS = new Set([
  "bot", "cpu", "brain", "zap", "rocket", "code", "terminal", "shield", "eye", "search", "wrench", "hammer",
  "lightbulb", "sparkles", "star", "heart", "flame", "bug", "cog", "database", "globe", "lock", "mail",
  "message-square", "file-code", "git-branch", "package", "puzzle", "target", "wand", "atom", "circuit-board",
  "radar", "swords", "telescope", "microscope", "crown", "gem", "hexagon", "pentagon", "fingerprint",
]);
const PAPERCLIP_AGENT_ROLES = new Set([
  "ceo", "cto", "cmo", "cfo", "security", "engineer", "designer", "pm", "qa", "devops", "researcher", "general",
]);
/** Each skill script, with an argument that makes it print usage without network access. */
const SKILL_SCRIPT_SMOKE_TESTS = [
  { skill: "micronaut-pr-review", script: "scripts/review-context.mjs", args: ["--help"], expect: /--mark-reviewed/ },
  { skill: "paperclip-plugin-tools", script: "scripts/plugin-tool.mjs", args: ["--help"], expect: /plugin-tool\.mjs call/ },
];

function toPosix(relativePath) {
  return relativePath.split(path.sep).join("/");
}

function normalizeText(value) {
  return value.replace(/\r\n/g, "\n").trim();
}

function parseFrontmatterMarkdown(markdown) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, body: normalized };
  }
  return { frontmatter: YAML.parse(match[1]) ?? {}, body: match[2] ?? "" };
}

function sortStrings(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

/** Export names company skills by key (`company/<id>/<slug>`); the package names them by slug. */
function skillSlug(reference) {
  return String(reference).split("/").pop();
}

function getTextFile(files, relativePath) {
  const value = files?.[relativePath];
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.content === "string") return value.content;
  throw new Error(`Export is missing text file ${relativePath}`);
}

function assertImportedAdapterConfig(actualAgent, expectedAdapter, agentSlug) {
  assert.equal(
    actualAgent?.adapterType ?? null,
    expectedAdapter?.type ?? null,
    `Adapter type mismatch for imported agent ${agentSlug}`,
  );

  if (!["claude_local", "codex_local", "opencode_local", "hermes_local", "acpx_local"].includes(expectedAdapter?.type)) {
    return;
  }

  const actualConfig = actualAgent?.adapterConfig ?? {};
  const expectedConfig = expectedAdapter?.config ?? {};
  const comparedKeys = expectedAdapter?.type === "claude_local"
    ? [
        "engine",
        "model",
        "effort",
        "dangerouslySkipPermissions",
        "permissionMode",
        "timeoutSec",
        "graceSec",
      ]
    : expectedAdapter?.type === "codex_local"
    ? [
        "engine",
        "model",
        "modelReasoningEffort",
        "dangerouslyBypassApprovalsAndSandbox",
        "timeoutSec",
        "graceSec",
      ]
    : expectedAdapter?.type === "hermes_local"
    ? [
        "provider",
        "model",
        "extraArgs",
        "hermesCommand",
        "cwd",
        "toolsets",
        "timeoutSec",
        "graceSec",
      ]
    : expectedAdapter?.type === "acpx_local"
      ? [
          "agent",
          "agentCommand",
          "mode",
          "permissionMode",
          "nonInteractivePermissions",
          "cwd",
          "toolsets",
          "timeoutSec",
          "graceSec",
          "warmHandleIdleMs",
        ]
      : [
        "model",
        "variant",
        "dangerouslySkipPermissions",
        "timeoutSec",
        "graceSec",
      ];

  for (const key of comparedKeys) {
    assert.deepEqual(
      actualConfig[key] ?? null,
      expectedConfig[key] ?? null,
      `${expectedAdapter.type} ${key} mismatch for imported agent ${agentSlug}`,
    );
  }
}

function assertImportedAgentRuntimeConfig(actualAgent, expectedRuntime, agentSlug) {
  const expectedHeartbeat = expectedRuntime?.heartbeat ?? null;
  if (expectedHeartbeat) {
    const actualHeartbeat = actualAgent?.runtimeConfig?.heartbeat ?? {};
    for (const [key, value] of Object.entries(expectedHeartbeat)) {
      assert.deepEqual(
        actualHeartbeat?.[key] ?? null,
        value,
        `Runtime heartbeat ${key} mismatch for imported agent ${agentSlug}`,
      );
    }
  }

  assert.equal(
    actualAgent?.runtimeConfig?.modelProfiles ?? null,
    null,
    `Imported agent ${agentSlug} must carry no runtimeConfig.modelProfiles; Paperclip removed model profiles in 2026.916.0`,
  );
}

async function walkFiles(rootDir, relativeDir) {
  const output = [];
  const entries = await readdir(path.join(rootDir, relativeDir), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const nextRelative = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      output.push(...(await walkFiles(rootDir, nextRelative)));
    } else {
      output.push(toPosix(nextRelative));
    }
  }
  return output;
}

async function collectPortableSourceFiles(rootDir) {
  const files = {};
  for (const relativePath of ROOT_PACKAGE_FILES) {
    files[relativePath] = await readFile(path.join(rootDir, relativePath), "utf8");
  }
  for (const relativeDir of ROOT_PACKAGE_DIRS) {
    for (const relativePath of await walkFiles(rootDir, relativeDir)) {
      files[relativePath] = await readFile(path.join(rootDir, relativePath), "utf8");
    }
  }
  return files;
}

/** Reads what the import must create from the package source, and checks the source on the way. */
async function loadSourceExpectations(rootDir) {
  const files = await collectPortableSourceFiles(rootDir);
  const extension = YAML.parse(files[".paperclip.yaml"]);
  const { frontmatter: company } = parseFrontmatterMarkdown(files["COMPANY.md"]);
  assert.ok(company.name && company.description, "COMPANY.md needs a name and a description");

  const skills = new Map();
  for (const relativePath of Object.keys(files).filter((file) => /^skills\/[^/]+\/SKILL\.md$/.test(file))) {
    const slug = relativePath.split("/")[1];
    const { frontmatter, body } = parseFrontmatterMarkdown(files[relativePath]);
    assert.equal(frontmatter.name, slug, `${relativePath} name must match its directory`);
    assert.ok(frontmatter.description, `${relativePath} needs a description`);
    skills.set(slug, { slug, name: frontmatter.name, description: frontmatter.description, path: relativePath, body });
  }

  const agents = new Map();
  for (const relativePath of Object.keys(files).filter((file) => /^agents\/[^/]+\/AGENTS\.md$/.test(file))) {
    const slug = relativePath.split("/")[1];
    const { frontmatter, body } = parseFrontmatterMarkdown(files[relativePath]);
    assert.ok(PAPERCLIP_AGENT_ROLES.has(frontmatter.role), `${relativePath} role must be one of ${[...PAPERCLIP_AGENT_ROLES].join(", ")}`);
    assert.ok(PAPERCLIP_AGENT_ICONS.has(frontmatter.metadata?.paperclip?.agentIcon), `${relativePath} needs a valid metadata.paperclip.agentIcon`);
    for (const skill of frontmatter.skills ?? []) {
      assert.ok(skills.has(skill), `${relativePath} uses skill ${skill}, which the package does not contain`);
    }
    const settings = extension.agents?.[slug];
    assert.ok(settings?.adapter, `.paperclip.yaml has no adapter for agent ${slug}`);
    agents.set(slug, {
      slug,
      name: frontmatter.name,
      role: frontmatter.role,
      title: frontmatter.title ?? null,
      reportsTo: frontmatter.reportsTo ?? null,
      skills: frontmatter.skills ?? [],
      path: relativePath,
      body,
      adapter: settings.adapter,
      runtime: settings.runtime ?? null,
    });
  }
  assert.deepEqual(sortStrings(Object.keys(extension.agents ?? {})), sortStrings([...agents.keys()]), ".paperclip.yaml agents must match agents/*/AGENTS.md");

  return { files, company, agents, skills };
}

function assertExportedBody(exportFiles, relativePath, expectedBody) {
  assert.equal(
    normalizeText(parseFrontmatterMarkdown(getTextFile(exportFiles, relativePath)).body),
    normalizeText(expectedBody),
    `Exported body of ${relativePath} must match the source package`,
  );
}

function isSupportedPaperclipNodeVersion(version = process.versions.node) {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // paperclipai@2026.916.0 declares engines.node >=24.11.0.
  return major === 24 ? minor >= 11 : major > 24;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to determine allocated port")));
        return;
      }
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }
        resolve(address.port);
      });
    });
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Process did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    const onExit = (code) => {
      cleanup();
      resolve(code ?? 0);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    function cleanup() {
      clearTimeout(timeout);
      child.off("exit", onExit);
      child.off("error", onError);
    }
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  child.kill("SIGTERM");
  try {
    await waitForExit(child, 15000);
  } catch {
    child.kill("SIGKILL");
    await waitForExit(child, 15000);
  }
}


function isolatedPaperclipEnv(overrides = {}) {
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (key.startsWith("PAPERCLIP_") || key === "DATABASE_URL" || key === "BETTER_AUTH_SECRET") {
      delete baseEnv[key];
    }
  }
  return {
    ...baseEnv,
    CI: "true",
    PAPERCLIP_OPEN_ON_LISTEN: "false",
    ...overrides,
  };
}

async function runNodeScript(scriptPath, args, { cwd, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) return resolve({ stdout, stderr });
      reject(new Error(`node ${scriptPath} ${args.join(" ")} failed with exit code ${code}\n${stdout}\n${stderr}`));
    });
  });
}

async function waitForConfigFile(configPath, serverHandle, timeoutMs = 60_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (serverHandle.child.exitCode !== null && !existsSync(configPath)) {
      throw new Error(
        `paperclipai onboard exited before writing ${configPath}.\n\n${serverHandle.logs()}`,
      );
    }
    if (existsSync(configPath)) {
      try {
        const raw = await readFile(configPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed?.server?.port && parsed?.database?.embeddedPostgresPort) {
          return parsed;
        }
      } catch {
        // keep polling until the config becomes valid JSON
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `Timed out waiting for onboarding to write ${configPath}.\n\n${serverHandle.logs()}`,
  );
}

function spawnServer(args, { env = {}, cwd = repoRoot } = {}) {
  const child = spawn(process.execPath, [paperclipCliPath, ...args], {
    cwd,
    env: isolatedPaperclipEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let logs = "";
  const appendLog = (chunk) => {
    logs += chunk.toString();
    if (logs.length > 100_000) {
      logs = logs.slice(-100_000);
    }
  };

  child.stdout.on("data", appendLog);
  child.stderr.on("data", appendLog);

  return {
    child,
    logs: () => logs,
  };
}

async function apiJson(baseUrl, pathname, { method = "GET", body } = {}) {
  const response = await fetch(new URL(pathname, baseUrl), {
    method,
    headers: {
      accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!response.ok) {
    throw new Error(
      `API ${method} ${pathname} failed with ${response.status}: ${text}`,
    );
  }
  return parsed;
}

async function waitForHealth(baseUrl, serverHandle, timeoutMs = 180_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (serverHandle.child.exitCode !== null) {
      throw new Error(
        `Paperclip exited before becoming healthy.\n\n${serverHandle.logs()}`,
      );
    }
    try {
      const health = await apiJson(baseUrl, "/api/health");
      if (health?.status === "ok") {
        return health;
      }
    } catch {
      // server is still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(
    `Timed out waiting for Paperclip health endpoint.\n\n${serverHandle.logs()}`,
  );
}

async function configureIsolatedInstance(dataDir) {
  const configPath = path.join(dataDir, "instances", "default", "config.json");
  const onboardingHandle = spawnServer(["onboard", "-y", "-d", dataDir], { cwd: dataDir });
  const config = await waitForConfigFile(configPath, onboardingHandle);
  await stopServer(onboardingHandle.child);
  config.server.port = await getFreePort();
  config.database.embeddedPostgresPort = await getFreePort();
  config.telemetry = { enabled: false };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return {
    configPath,
    port: config.server.port,
  };
}

async function main() {
  assert.ok(existsSync(paperclipPackageEntrypointPath), "paperclipai is not installed. Run `npm install` first.");
  assert.ok(isSupportedPaperclipNodeVersion(), `Node ${process.version} is unsupported for paperclipai@2026.916.0. Use Node >=24.11.0.`);

  const expected = await loadSourceExpectations(repoRoot);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "micronaut-agent-company-"));
  let serverHandle = null;

  try {
    console.log("Bootstrapping isolated Paperclip instance...");
    const { port } = await configureIsolatedInstance(dataDir);
    const baseUrl = `http://127.0.0.1:${port}`;
    serverHandle = spawnServer(["run", "-d", dataDir], { cwd: dataDir, env: { PORT: String(port) } });
    await waitForHealth(baseUrl, serverHandle);
    assert.deepEqual(await apiJson(baseUrl, "/api/companies"), [], "Expected an empty Paperclip instance");

    console.log("Importing the package through the Paperclip API...");
    const importResult = await apiJson(baseUrl, "/api/companies/import", {
      method: "POST",
      body: {
        source: { type: "inline", rootPath: "micronaut-agent-company", files: expected.files },
        include: { company: true, agents: true, projects: true, issues: true, skills: true },
        target: { mode: "new_company" },
        agents: "all",
        collisionStrategy: "rename",
      },
    });
    const companyId = importResult?.company?.id;
    assert.ok(companyId, "Import did not return a company id");
    assert.deepEqual(importResult.warnings ?? [], [], "Import should not emit warnings");

    const company = await apiJson(baseUrl, `/api/companies/${companyId}`);
    assert.equal(company.name, expected.company.name);
    assert.equal(company.description, expected.company.description);

    const importedAgents = await apiJson(baseUrl, `/api/companies/${companyId}/agents`);
    assert.deepEqual(sortStrings(importedAgents.map((agent) => agent.name)), sortStrings([...expected.agents.values()].map((agent) => agent.name)));
    for (const expectedAgent of expected.agents.values()) {
      const listed = importedAgents.find((agent) => agent.name === expectedAgent.name);
      const actualAgent = await apiJson(baseUrl, `/api/agents/${listed.id}`);
      assert.equal(actualAgent.role, expectedAgent.role, `Role mismatch for ${expectedAgent.slug}`);
      assert.equal(actualAgent.title ?? null, expectedAgent.title, `Title mismatch for ${expectedAgent.slug}`);
      assertImportedAdapterConfig(actualAgent, expectedAgent.adapter, expectedAgent.slug);
      assertImportedAgentRuntimeConfig(actualAgent, expectedAgent.runtime, expectedAgent.slug);
    }
    const importedIssues = await apiJson(baseUrl, `/api/companies/${companyId}/issues`);
    assert.deepEqual(importedIssues, [], "The package must not create Paperclip issues");
    const importedRoutines = await apiJson(baseUrl, `/api/companies/${companyId}/routines`);
    assert.deepEqual(importedRoutines, [], "The package must not create routines");

    console.log("Exporting the company and checking the round trip...");
    const exportResult = await apiJson(baseUrl, `/api/companies/${companyId}/export`, {
      method: "POST",
      body: { include: { company: true, agents: true, projects: true, issues: true, skills: true } },
    });
    assert.deepEqual(exportResult.warnings ?? [], [], "Export should not emit warnings");
    assert.equal(exportResult.manifest.company?.name, expected.company.name);
    assert.equal(exportResult.manifest.agents.length, expected.agents.size);
    for (const expectedAgent of expected.agents.values()) {
      const actualAgent = exportResult.manifest.agents.find((agent) => agent.slug === expectedAgent.slug);
      assert.ok(actualAgent, `Missing exported agent ${expectedAgent.slug}`);
      assert.equal(actualAgent.name, expectedAgent.name);
      assert.equal(actualAgent.path, expectedAgent.path);
      assert.deepEqual(sortStrings((actualAgent.skills ?? []).map(skillSlug)), sortStrings(expectedAgent.skills), `Skill list mismatch for ${expectedAgent.slug}`);
      assertExportedBody(exportResult.files, actualAgent.path, expectedAgent.body);
    }

    const scriptWorkspace = path.join(dataDir, "exported-skills");
    for (const expectedSkill of expected.skills.values()) {
      const actualSkill = exportResult.manifest.skills.find((skill) => skill.slug === expectedSkill.slug);
      assert.ok(actualSkill, `Missing exported skill ${expectedSkill.slug}`);
      assert.equal(actualSkill.description ?? null, expectedSkill.description);
      assertExportedBody(exportResult.files, actualSkill.path, expectedSkill.body);
      for (const smoke of SKILL_SCRIPT_SMOKE_TESTS.filter((entry) => entry.skill === expectedSkill.slug)) {
        const exportedScriptPath = path.posix.join(path.posix.dirname(actualSkill.path), smoke.script);
        const exportedScript = getTextFile(exportResult.files, exportedScriptPath);
        assert.equal(exportedScript, await readFile(path.join(repoRoot, "skills", smoke.skill, smoke.script), "utf8"), `${exportedScriptPath} must survive import and export unchanged`);
        const runtimePath = path.join(scriptWorkspace, ...exportedScriptPath.split("/"));
        await mkdir(path.dirname(runtimePath), { recursive: true });
        await writeFile(runtimePath, exportedScript, "utf8");
        const { stdout } = await runNodeScript(runtimePath, smoke.args, { cwd: scriptWorkspace });
        assert.match(stdout, smoke.expect, `${exportedScriptPath} must run from the exported copy`);
      }
    }
    for (const smoke of SKILL_SCRIPT_SMOKE_TESTS) {
      assert.ok(expected.skills.has(smoke.skill), `Smoke test names unknown skill ${smoke.skill}`);
    }

    console.log("Paperclip import and export verified.");
  } finally {
    await stopServer(serverHandle?.child);
    await rm(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
