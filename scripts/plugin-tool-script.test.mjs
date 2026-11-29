import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = fileURLToPath(new URL("../skills/paperclip-plugin-tools/scripts/plugin-tool.mjs", import.meta.url));
const ISSUE_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const COMPANY_ID = "44444444-4444-4444-8444-444444444444";
const PROJECT_ID = "55555555-5555-4555-8555-555555555555";
const execFileAsync = promisify(execFile);

async function run(args, baseUrl, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { ...process.env, PAPERCLIP_API_URL: baseUrl, PAPERCLIP_API_KEY: "test-agent-key", PAPERCLIP_AGENT_ID: AGENT_ID, PAPERCLIP_RUN_ID: RUN_ID, PAPERCLIP_TASK_ID: ISSUE_ID, PAPERCLIP_COMPANY_ID: COMPANY_ID, PAPERCLIP_PROJECT_ID: PROJECT_ID, ...env },
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return { status: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

async function fixture() {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method, url: req.url, body, runId: req.headers["x-paperclip-run-id"] });
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== "Bearer test-agent-key") { res.statusCode = 401; res.end(JSON.stringify({ error: "unauthorized" })); return; }
    if (req.url === "/api/plugins/tools" && req.method === "GET") {
      if (req.headers["x-test-empty"] === "1") { res.end(JSON.stringify([])); return; }
      res.end(JSON.stringify([
        { name: "paperclip-github-plugin:get_issue", description: "Fetch a GitHub issue", parametersSchema: { type: "object", required: ["repository"], properties: { repository: { type: "string" }, issueNumber: { type: "integer" } } } },
        { name: "paperclip-github-plugin:add_issue_comment", description: "Comment", parametersSchema: { type: "object", required: ["body"], properties: { body: { type: "string" }, llmModel: { type: "string" }, repository: { type: "string" } } } }
      ])); return;
    }
    if (req.url === `/api/issues/${ISSUE_ID}` && req.method === "PATCH") { res.end(JSON.stringify({ id: ISSUE_ID, status: body.status })); return; }
    if (req.url === `/api/issues/${ISSUE_ID}` && req.method === "GET") { res.end(JSON.stringify({ id: ISSUE_ID, companyId: COMPANY_ID, projectId: PROJECT_ID })); return; }
    if (req.url === "/api/plugins/tools/execute" && req.method === "POST") {
      if (!body.runContext?.agentId || !body.runContext?.runId || !body.runContext?.companyId) {
        res.statusCode = 400; res.end(JSON.stringify({ error: '"runContext" must include agentId, runId, and companyId' })); return;
      }
      if (body.tool === "paperclip-github-plugin:create_pull_request") { res.statusCode = 403; res.end(JSON.stringify({ error: "Tool denied by policy", reasonCode: "deny_default" })); return; }
      if (body.tool === "paperclip-github-plugin:get_issue" && !body.parameters?.issueNumber) {
        res.end(JSON.stringify({ pluginId: "paperclip-github-plugin", toolName: "get_issue", result: { error: "issueNumber is required when paperclipIssueId is not provided." } })); return;
      }
      res.end(JSON.stringify({ pluginId: "paperclip-github-plugin", toolName: "get_issue", result: { number: body.parameters.issueNumber, title: "Example" } })); return;
    }
    res.statusCode = 404; res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("call sends parameters (not arguments) and the full run context from the environment", async () => {
  const f = await fixture();
  try {
    const result = await run(["call", "paperclip-github-plugin:get_issue", "--params", '{"repository":"micronaut-projects/micronaut-maven-plugin","issueNumber":1712}'], f.baseUrl);
    assert.equal(result.status, 0, result.stderr);
    const execute = f.requests.find((r) => r.url === "/api/plugins/tools/execute");
    assert.deepEqual(execute.body, { tool: "paperclip-github-plugin:get_issue", parameters: { repository: "micronaut-projects/micronaut-maven-plugin", issueNumber: 1712 }, runContext: { agentId: AGENT_ID, runId: RUN_ID, companyId: COMPANY_ID, projectId: PROJECT_ID } });
    assert.ok(!("arguments" in execute.body));
        assert.match(result.stdout, /"title": "Example"/);
  } finally { await f.close(); }
});

test("a run woken by a GitHub event sends no projectId and never looks up an issue", async () => {
  const f = await fixture();
  try {
    const result = await run(["call", "paperclip-github-plugin:get_issue", "--params", '{"issueNumber":1}'], f.baseUrl, { PAPERCLIP_TASK_ID: "", PAPERCLIP_PROJECT_ID: "" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.requests.find((r) => r.url === "/api/plugins/tools/execute").body.runContext, { agentId: AGENT_ID, runId: RUN_ID, companyId: COMPANY_ID });
    assert.equal(f.requests.some((r) => r.url.startsWith("/api/issues/")), false);
    const missing = await run(["call", "paperclip-github-plugin:get_issue", "--params", "{}"], f.baseUrl, { PAPERCLIP_COMPANY_ID: "" });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /PAPERCLIP_COMPANY_ID is required/);
  } finally { await f.close(); }
});

test("call reads parameters from --params-file", async () => {
  const f = await fixture();
  try {
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "plugin-tool-"));
    const file = join(dir, "params.json");
    writeFileSync(file, JSON.stringify({ issueNumber: 42 }));
    const result = await run(["call", "paperclip-github-plugin:get_issue", "--params-file", file], f.baseUrl);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.requests.find((r) => r.url === "/api/plugins/tools/execute").body.parameters.issueNumber, 42);
  } finally { await f.close(); }
});

test("gateway denials and tool-level errors exit 2 with the payload printed", async () => {
  const f = await fixture();
  try {
    const denied = await run(["call", "paperclip-github-plugin:create_pull_request", "--params", "{}"], f.baseUrl);
    assert.equal(denied.status, 2);
    assert.match(denied.stdout, /deny_default/);
    const toolError = await run(["call", "paperclip-github-plugin:get_issue"], f.baseUrl);
    assert.equal(toolError.status, 2);
    assert.match(toolError.stdout, /issueNumber is required/);
  } finally { await f.close(); }
});

test("list prints one line per tool, required parameters first", async () => {
  const f = await fixture();
  try {
    const result = await run(["list"], f.baseUrl);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "paperclip-github-plugin:get_issue(repository, issueNumber?)\npaperclip-github-plugin:add_issue_comment(body, repository?)\n");
  } finally { await f.close(); }
});

test("list --schemas prints the full schemas, of the named tools or of all", async () => {
  const f = await fixture();
  try {
    const one = await run(["list", "--schemas", "get_issue"], f.baseUrl);
    assert.equal(one.status, 0, one.stderr);
    const parsed = JSON.parse(one.stdout);
    assert.equal(parsed.count, 1);
    assert.equal(parsed.tools[0].name, "paperclip-github-plugin:get_issue");
    assert.deepEqual(parsed.tools[0].parametersSchema.required, ["repository"]);
    assert.equal(JSON.parse((await run(["list", "--schemas"], f.baseUrl)).stdout).count, 2);
    assert.equal((await run(["list", "--schemas", "missing_tool"], f.baseUrl)).status, 2);
    assert.equal((await run(["list", "--verbose"], f.baseUrl)).status, 1);
  } finally { await f.close(); }
});

test("list exits 2 on an empty inventory (fail-closed gateway with no bound profile)", async () => {
  const f = await fixture();
  try {
    const result = await run(["list"], f.baseUrl, { PLUGIN_TOOL_TEST_EMPTY: "1" });
    assert.equal(result.status, 2);
    assert.match(result.stdout, /no tools: this agent has no tool-access grant/);
  } finally { await f.close(); }
});

test("usage errors fail before any network access", async () => {
  const f = await fixture();
  try {
    for (const args of [["call"], ["call", "get_issue"], ["call", "paperclip-github-plugin:get_issue", "--params", "[1]"], ["call", "paperclip-github-plugin:get_issue", "--arguments", "{}"], ["execute", "x:y"]]) {
      const result = await run(args, f.baseUrl);
      assert.equal(result.status, 1, `${args.join(" ")} should fail with exit 1`);
    }
    assert.equal(f.requests.length, 0);
    const unsafe = await run(["call", "paperclip-github-plugin:get_issue", "--params", "{}"], "http://example.com");
    assert.equal(unsafe.status, 1);
    assert.match(unsafe.stderr, /requires HTTPS outside loopback/);
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});

test("finish sets the run's wake issue to done, and is a no-op without a task", async () => {
  const f = await fixture();
  try {
    const result = await run(["finish"], f.baseUrl);
    assert.equal(result.status, 0, result.stderr);
    const patch = f.requests.find((r) => r.method === "PATCH");
    assert.deepEqual([patch.url, patch.body, patch.runId], [`/api/issues/${ISSUE_ID}`, { status: "done" }, RUN_ID]);
    assert.match(result.stdout, /"finished":true/);

    const none = await run(["finish"], f.baseUrl, { PAPERCLIP_TASK_ID: "" });
    assert.equal(none.status, 0, none.stderr);
    assert.match(none.stdout, /"reason":"no task"/);
    assert.equal(f.requests.filter((r) => r.method === "PATCH").length, 1);

    const refused = await run(["finish"], f.baseUrl, { PAPERCLIP_TASK_ID: "66666666-6666-4666-8666-666666666666" });
    assert.equal(refused.status, 2);
  } finally { await f.close(); }
});

test("finish --summary-file closes the issue with the report as its comment", async () => {
  const f = await fixture();
  const dir = mkdtempSync(path.join(os.tmpdir(), "plugin-tool-"));
  try {
    const summary = path.join(dir, "report.md");
    writeFileSync(summary, "## Week 48\n\n3 issues triaged.\n");
    const result = await run(["finish", "--summary-file", summary], f.baseUrl);
    assert.equal(result.status, 0, result.stderr);
    const patch = f.requests.find((r) => r.method === "PATCH");
    assert.deepEqual(patch.body, { status: "done", comment: "## Week 48\n\n3 issues triaged." });

    writeFileSync(summary, "  ");
    assert.equal((await run(["finish", "--summary-file", summary], f.baseUrl)).status, 1);
    assert.equal((await run(["finish", "--summary"], f.baseUrl)).status, 1);
  } finally { await f.close(); }
});
