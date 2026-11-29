#!/usr/bin/env node
// Deterministic Paperclip tool-gateway client for agent runs.
// Builds the exact `POST /api/plugins/tools/execute` body the host expects
// ({ tool, parameters, runContext: { agentId, runId, companyId, projectId? } })
// from the run environment, so no run has to rediscover the payload shape.
// projectId is optional: a run woken by a GitHub event belongs to no project.

import process from "node:process";
import { readFileSync } from "node:fs";

function usage() {
  return `Usage:
  plugin-tool.mjs list [--schemas [<tool>...]]
  plugin-tool.mjs call <pluginId:tool> [--params '<json object>' | --params-file <path>]
  plugin-tool.mjs finish [--summary-file <markdown file>]

list prints one line per tool this agent may call: its name and parameters, required first, optional
ones marked with ?. --schemas prints the full JSON schemas instead, of the named tools or of all.

finish sets the run's wake issue (PAPERCLIP_TASK_ID) to done. A run with no task has nothing to close.
--summary-file adds the file's text (at most 20,000 characters) as the closing comment; only the
Steward's weekly report uses it.

Environment: PAPERCLIP_API_URL, PAPERCLIP_API_KEY, PAPERCLIP_AGENT_ID, PAPERCLIP_RUN_ID and
PAPERCLIP_COMPANY_ID. PAPERCLIP_PROJECT_ID is sent when set; runs woken by GitHub events have none.

Exit codes: 0 success; 1 usage or environment error; 2 the gateway denied or the tool returned an error.`;
}

/** `a, b, c?` from a JSON schema: required parameters first, optional ones marked with `?`. */
function describeParameters(schema) {
  const properties = Object.keys(schema?.properties ?? {}).filter((name) => name !== "llmModel");
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  return [...properties.filter((name) => required.has(name)), ...properties.filter((name) => !required.has(name)).map((name) => `${name}?`)].join(", ");
}

function required(value, name) {
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function config() {
  const baseUrl = required(process.env.PAPERCLIP_API_URL, "PAPERCLIP_API_URL");
  const configured = new URL(baseUrl);
  if (!["http:", "https:"].includes(configured.protocol)) throw new Error("PAPERCLIP_API_URL must use HTTP or HTTPS.");
  if (configured.username || configured.password || configured.search || configured.hash) {
    throw new Error("PAPERCLIP_API_URL must not contain credentials, query parameters, or a fragment.");
  }
  if (configured.pathname !== "/") throw new Error("PAPERCLIP_API_URL must be an origin without a path.");
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(configured.hostname);
  if (configured.protocol === "http:" && !loopback) throw new Error("PAPERCLIP_API_URL requires HTTPS outside loopback.");
  return { origin: new URL(configured.origin), apiKey: required(process.env.PAPERCLIP_API_KEY, "PAPERCLIP_API_KEY") };
}

async function request(client, pathname, { method = "GET", body, runId } = {}) {
  const target = new URL(pathname.replace(/^\//, ""), `${client.origin.href.replace(/\/$/, "")}/`);
  if (target.origin !== client.origin.origin) throw new Error("Refusing to send Paperclip credentials across origins.");
  const headers = { Authorization: `Bearer ${client.apiKey}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (runId) headers["X-Paperclip-Run-Id"] = runId;
  if (process.env.PLUGIN_TOOL_TEST_EMPTY === "1") headers["x-test-empty"] = "1";
  const response = await fetch(target, { method, redirect: "error", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let payload = null;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = { raw: text.slice(0, 500) }; }
  }
  return { status: response.status, ok: response.ok, payload };
}

function parseArgs(argv) {
  const command = argv.shift();
  if (!command || command === "--help" || command === "-h") return { command: "help" };
  if (command === "list") {
    if (argv.length === 0) return { command, schemas: false, names: [] };
    if (argv[0] !== "--schemas") throw new Error(`Unexpected argument: ${argv[0]}`);
    return { command, schemas: true, names: argv.slice(1).map((name) => name.includes(":") ? name : `paperclip-github-plugin:${name}`) };
  }
  if (command === "finish") {
    if (argv.length === 0) return { command };
    if (argv[0] !== "--summary-file" || !argv[1] || argv.length > 2) throw new Error(`Unexpected argument: ${argv[0]}`);
    const summary = readFileSync(argv[1], "utf8").trim();
    if (!summary) throw new Error("The summary file is empty.");
    if (summary.length > 20000) throw new Error("The summary is longer than 20,000 characters.");
    return { command, summary };
  }
  if (command !== "call") throw new Error(`Unknown command: ${command}`);
  const tool = argv.shift();
  if (!tool || tool.startsWith("-")) throw new Error("call requires a <pluginId:tool> name.");
  if (!/^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/.test(tool)) throw new Error("Tool names look like <pluginId>:<tool>, e.g. paperclip-github-plugin:get_issue.");
  let params;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (token === "--params" || token === "--params-file") {
      if (params !== undefined) throw new Error("Give --params or --params-file once.");
      if (!value || value.startsWith("--")) throw new Error(`${token} requires a value.`);
      const raw = token === "--params" ? value : readFileSync(value, "utf8");
      try { params = JSON.parse(raw); } catch { throw new Error("Parameters must be a JSON object."); }
      if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Parameters must be a JSON object.");
      index += 1;
      continue;
    }
    throw new Error(`Unknown option ${token} for call.`);
  }
  return { command, tool, params: params ?? {} };
}

function runContext() {
  const agentId = required(process.env.PAPERCLIP_AGENT_ID, "PAPERCLIP_AGENT_ID");
  const runId = required(process.env.PAPERCLIP_RUN_ID, "PAPERCLIP_RUN_ID");
  const companyId = required(process.env.PAPERCLIP_COMPANY_ID, "PAPERCLIP_COMPANY_ID");
  // A run woken by a GitHub event has no project; the host accepts a missing projectId.
  const projectId = process.env.PAPERCLIP_PROJECT_ID || null;
  return { agentId, runId, companyId, ...(projectId ? { projectId } : {}) };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === "help") { process.stdout.write(`${usage()}\n`); return 0; }
  const client = config();
  if (parsed.command === "list") {
    const response = await request(client, "/api/plugins/tools");
    if (!response.ok) throw new Error(`GET /api/plugins/tools failed: ${response.status} ${response.payload?.error ?? ""}`.trim());
    const tools = (Array.isArray(response.payload) ? response.payload : response.payload?.tools ?? response.payload?.items ?? [])
      .map((t) => ({ name: t.name ?? t.toolName ?? t.id, description: t.description ?? null, parametersSchema: t.parametersSchema ?? t.inputSchema ?? null }));
    if (parsed.schemas) {
      const chosen = parsed.names.length ? tools.filter((t) => parsed.names.includes(t.name)) : tools;
      process.stdout.write(`${JSON.stringify({ count: chosen.length, tools: chosen }, null, 2)}\n`);
      return chosen.length === 0 ? 2 : 0;
    }
    // One line per tool keeps this cheap to read; the skill lists every parameter already.
    for (const t of tools) process.stdout.write(`${t.name}(${describeParameters(t.parametersSchema)})\n`);
    if (tools.length === 0) process.stdout.write("no tools: this agent has no tool-access grant\n");
    return tools.length === 0 ? 2 : 0;
  }
  if (parsed.command === "finish") {
    // A wake from the GitHub plugin runs on a hidden wake issue. Leaving it open makes Paperclip
    // start a follow-up run at once, so the run closes it as its last step.
    const taskId = process.env.PAPERCLIP_TASK_ID;
    if (!taskId) { process.stdout.write(`${JSON.stringify({ finished: false, reason: "no task" })}\n`); return 0; }
    if (!/^[A-Za-z0-9-]{1,64}$/.test(taskId)) throw new Error("PAPERCLIP_TASK_ID is not an issue id.");
    const runId = required(process.env.PAPERCLIP_RUN_ID, "PAPERCLIP_RUN_ID");
    const response = await request(client, `/api/issues/${taskId}`, { method: "PATCH", body: { status: "done", ...(parsed.summary ? { comment: parsed.summary } : {}) }, runId });
    process.stdout.write(`${JSON.stringify({ finished: response.ok, issueId: taskId, httpStatus: response.status, ...(response.ok ? {} : { error: response.payload?.error ?? null }) })}\n`);
    return response.ok ? 0 : 2;
  }
  const context = runContext();
  const response = await request(client, "/api/plugins/tools/execute", { method: "POST", body: { tool: parsed.tool, parameters: parsed.params, runContext: context } });
  process.stdout.write(`${JSON.stringify({ tool: parsed.tool, httpStatus: response.status, ...(response.payload && typeof response.payload === "object" ? response.payload : { result: response.payload }) }, null, 2)}\n`);
  if (!response.ok) return 2;
  const result = response.payload?.result;
  if (result && typeof result === "object" && !Array.isArray(result) && typeof result.error === "string") return 2;
  return 0;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
