#!/usr/bin/env python3
"""Installs new releases of paperclip-github-plugin and this company package on the Paperclip host.

Run by cliponaut-autodeploy.timer (see README.md "Automatic deploys"). Each run:

1. Finds the newest plugin release on npm and the newest company release on GitHub.
2. Does nothing when both are already live, or when a version already failed MAX_ATTEMPTS times.
3. Waits until no agent run is running, so no run is cut off mid tool call. Queued runs are fine:
   an agent makes its first tool call well after the few seconds an install takes.
4. Backs up what it changes, installs, checks the result, and rolls back to the previous version
   when anything fails.

Plugin: POST /api/plugins/<id>/upgrade, then the plugin must be `ready` and healthy on the new
version. Its company config is backed up first; upgrades don't write it.

Company: board import (preview, then import with collision strategy `replace`), then the fix-ups
Paperclip needs after an import into an existing company: the managed-instructions fields, the
deployment wiring kept in each agent's adapter config (env secret bindings and keys the package does
not set), each agent's AGENTS.md written through the revision API, and the package's
maxConcurrentRuns. Then all of it is checked.

Standard library only. Configuration in /etc/cliponaut-autodeploy.json (see example.json).
"""

from __future__ import annotations

import argparse
import copy
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULTS = {
    "paperclipUrl": "http://127.0.0.1:3200",
    "authFile": "~/.paperclip-cli/auth.json",
    "authKey": "https://cliponaut.micronaut.fun",
    "companyId": "",
    "pluginId": "",
    "pluginPackage": "paperclip-github-plugin",
    "companyRepository": "micronaut-projects/micronaut-agent-company",
    "stateFile": "~/.local/state/cliponaut-autodeploy/state.json",
    "backupDir": "~/backups/autodeploy",
    "lockFile": "~/.local/state/cliponaut-autodeploy/lock",
    "minReleaseAgeMinutes": 10,
    "maxWaitMinutes": 40,
    "pollSeconds": 20,
    "maxAttempts": 2,
    "deployPlugin": True,
    "deployCompany": True,
}

INSTRUCTION_FIELDS = (
    "instructionsBundleMode",
    "instructionsEntryFile",
    "instructionsRootPath",
    "instructionsFilePath",
)
# Adapter config keys that belong to this deployment, not the package: always put back as they were.
PRESERVED_KEYS = ("env",) + INSTRUCTION_FIELDS


class DeployError(Exception):
    pass


def log(message: str) -> None:
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"{stamp} {message}", flush=True)


# ---------------------------------------------------------------------------------------------
# Versions


def parse_version(raw: str | None):
    if not raw:
        return None
    text = raw.strip()
    if text.startswith("v"):
        text = text[1:]
    core, _, pre = text.partition("-")
    parts = core.split(".")
    if len(parts) != 3 or not all(p.isdigit() for p in parts):
        return None
    # A release sorts after its prereleases.
    return (int(parts[0]), int(parts[1]), int(parts[2]), 0 if pre else 1, pre)


def is_newer(candidate: str | None, current: str | None) -> bool:
    c, k = parse_version(candidate), parse_version(current)
    if c is None:
        return False
    if k is None:
        return True
    return c > k


def strip_frontmatter(markdown: str) -> str:
    text = markdown.replace("\r\n", "\n")
    if not text.startswith("---\n"):
        return text
    end = text.find("\n---\n", 4)
    if end < 0:
        raise DeployError("AGENTS.md frontmatter is not closed")
    return text[end + 5 :].lstrip("\n")


def sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:12]


# ---------------------------------------------------------------------------------------------
# HTTP


class Http:
    def __init__(self, base: str, token: str | None):
        self.base = base.rstrip("/")
        self.token = token

    def request(self, method: str, path: str, body=None, timeout: int = 300):
        url = path if path.startswith("http") else self.base + path
        data = None if body is None else json.dumps(body).encode()
        headers = {"Accept": "application/json", "User-Agent": "cliponaut-autodeploy"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if self.token and url.startswith(self.base):
            headers["Authorization"] = f"Bearer {self.token}"
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as err:
            detail = err.read().decode(errors="replace")[:500]
            raise DeployError(f"{method} {path} -> HTTP {err.code}: {detail}") from None
        except urllib.error.URLError as err:
            raise DeployError(f"{method} {path} failed: {err.reason}") from None
        if not raw:
            return None
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return raw

    def get(self, path, **kw):
        return self.request("GET", path, **kw)

    def post(self, path, body, **kw):
        return self.request("POST", path, body, **kw)

    def patch(self, path, body, **kw):
        return self.request("PATCH", path, body, **kw)

    def put(self, path, body, **kw):
        return self.request("PUT", path, body, **kw)


def fetch_bytes(url: str, timeout: int = 120) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "cliponaut-autodeploy"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except urllib.error.URLError as err:
        raise DeployError(f"GET {url} failed: {err}") from None


def fetch_json(url: str):
    return json.loads(fetch_bytes(url))


# ---------------------------------------------------------------------------------------------
# State, backups


class Deployer:
    def __init__(self, config: dict, dry_run: bool = False):
        self.cfg = config
        self.dry_run = dry_run
        self.state_path = Path(os.path.expanduser(config["stateFile"]))
        self.backup_root = Path(os.path.expanduser(config["backupDir"]))
        token = self._token()
        self.api = Http(config["paperclipUrl"], token)
        self.company = config["companyId"]
        self.plugin = config["pluginId"]
        if not self.company or not self.plugin:
            raise DeployError("companyId and pluginId must be configured")

    def _token(self) -> str:
        auth = json.loads(Path(os.path.expanduser(self.cfg["authFile"])).read_text())
        creds = auth.get("credentials", {})
        entry = creds.get(self.cfg["authKey"]) or next(iter(creds.values()), None)
        token = (entry or {}).get("token")
        if not token:
            raise DeployError("no board token in authFile")
        return token

    # state ----------------------------------------------------------------------------------
    def load_state(self) -> dict:
        if self.state_path.exists():
            return json.loads(self.state_path.read_text())
        return {"plugin": {}, "company": {}}

    def save_state(self, state: dict) -> None:
        if self.dry_run:
            return
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n")
        tmp.replace(self.state_path)

    def backup(self, name: str, data) -> Path:
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        self.backup_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = self.backup_root / f"{stamp}-{name}.json"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump(data, fh, indent=2, sort_keys=True)
        return path

    # quiet window ---------------------------------------------------------------------------
    def running_runs(self) -> list:
        runs = self.api.get(f"/api/companies/{self.company}/live-runs") or []
        if isinstance(runs, dict):
            runs = runs.get("runs") or runs.get("items") or []
        return [r for r in runs if r.get("status") == "running"]

    def wait_for_quiet(self) -> bool:
        deadline = time.monotonic() + self.cfg["maxWaitMinutes"] * 60
        announced = False
        while True:
            running = self.running_runs()
            if not running:
                return True
            if not announced:
                log(f"waiting: {len(running)} agent run(s) running")
                announced = True
            if time.monotonic() >= deadline:
                log("no quiet moment; trying again on the next run")
                return False
            time.sleep(self.cfg["pollSeconds"])

    # plugin ---------------------------------------------------------------------------------
    def plugin_record(self) -> dict:
        record = self.api.get(f"/api/plugins/{self.plugin}")
        if not isinstance(record, dict):
            raise DeployError("plugin not found")
        return record

    def plugin_config(self):
        """The plugin's company config (configJson), or None when it has none."""
        record = self.api.get(f"/api/plugins/{self.plugin}/config?companyId={self.company}")
        return record.get("configJson") if isinstance(record, dict) else None

    def latest_plugin_release(self) -> str | None:
        meta = fetch_json(f"https://registry.npmjs.org/{self.cfg['pluginPackage']}")
        latest = (meta.get("dist-tags") or {}).get("latest")
        published = (meta.get("time") or {}).get(latest or "")
        if not latest or not published:
            return None
        age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(published.replace("Z", "+00:00"))
        if age < dt.timedelta(minutes=self.cfg["minReleaseAgeMinutes"]):
            log(f"plugin {latest} published {int(age.total_seconds())}s ago; waiting for npm to settle")
            return None
        return latest

    def upgrade_plugin(self, version: str) -> dict:
        return self.api.post(f"/api/plugins/{self.plugin}/upgrade", {"version": version}, timeout=900)

    def check_plugin(self, version: str, config_before) -> None:
        deadline = time.monotonic() + 180
        while True:
            record = self.plugin_record()
            if record.get("version") == version and record.get("status") == "ready":
                break
            if time.monotonic() >= deadline:
                raise DeployError(
                    f"plugin is {record.get('status')} on {record.get('version')}, expected ready on {version}"
                    + (f": {record.get('lastError')}" if record.get("lastError") else "")
                )
            time.sleep(5)
        if self.plugin_config() != config_before:
            # Upgrades don't write the config; a difference is someone else's edit, so keep it.
            log("note: the plugin config changed during the upgrade (kept; the backup has the old one)")
        health = self.api.get(f"/api/plugins/{self.plugin}/health")
        if isinstance(health, dict) and health.get("healthy") is False:
            raise DeployError(f"plugin health check failed: {json.dumps(health)[:400]}")

    def deploy_plugin(self, state: dict) -> None:
        latest = self.latest_plugin_release()
        record = self.plugin_record()
        current = record.get("version")
        pstate = state.setdefault("plugin", {})
        if not is_newer(latest, current):
            return
        if pstate.get("failed", {}).get(latest, 0) >= self.cfg["maxAttempts"]:
            log(f"plugin {latest} failed {self.cfg['maxAttempts']} times; skipping it until a newer release")
            return
        log(f"plugin {current} -> {latest}")
        if self.dry_run or not self.wait_for_quiet():
            return
        config_before = self.plugin_config()
        self.backup(f"plugin-{current}-config", {"plugin": record, "config": config_before})
        try:
            self.upgrade_plugin(latest)
            self.check_plugin(latest, config_before)
        except DeployError as err:
            log(f"plugin {latest} failed: {err}; rolling back to {current}")
            pstate.setdefault("failed", {})[latest] = pstate.get("failed", {}).get(latest, 0) + 1
            self.save_state(state)
            self.rollback_plugin(current, config_before)
            raise
        pstate["deployed"] = latest
        pstate["deployedAt"] = dt.datetime.now(dt.timezone.utc).isoformat()
        self.save_state(state)
        log(f"plugin {latest} is live")

    def rollback_plugin(self, version: str, config_before) -> None:
        try:
            record = self.plugin_record()
            if record.get("version") != version or record.get("status") != "ready":
                self.upgrade_plugin(version)
            self.check_plugin(version, config_before)
            log(f"plugin rolled back to {version}")
        except DeployError as err:
            log(f"ROLLBACK FAILED for the plugin: {err}")
            raise

    # company --------------------------------------------------------------------------------
    def latest_company_release(self) -> str | None:
        repo = self.cfg["companyRepository"]
        release = fetch_json(f"https://api.github.com/repos/{repo}/releases/latest")
        tag = release.get("tag_name")
        return tag[1:] if tag and tag.startswith("v") else tag

    def package_files(self, version: str) -> dict:
        """AGENTS.md of each agent (frontmatter stripped) and .paperclip.yaml text, from the release."""
        repo = self.cfg["companyRepository"]
        data = fetch_bytes(f"https://codeload.github.com/{repo}/tar.gz/refs/tags/v{version}")
        agents, paperclip_yaml = {}, None
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
            for member in tar.getmembers():
                parts = member.name.split("/")[1:]
                if not member.isfile():
                    continue
                if len(parts) == 3 and parts[0] == "agents" and parts[2] == "AGENTS.md":
                    agents[parts[1]] = strip_frontmatter(tar.extractfile(member).read().decode())
                elif parts == [".paperclip.yaml"]:
                    paperclip_yaml = tar.extractfile(member).read().decode()
        if not agents:
            raise DeployError(f"release v{version} has no agents/*/AGENTS.md")
        return {"agents": agents, "concurrency": max_concurrent_runs(paperclip_yaml)}

    def import_body(self, version: str) -> dict:
        repo = self.cfg["companyRepository"]
        return {
            "source": {"type": "github", "url": f"https://github.com/{repo}/tree/v{version}"},
            "target": {"mode": "existing_company", "companyId": self.company},
            "include": {"company": True, "agents": True, "skills": True},
            "agents": "all",
            "collisionStrategy": "replace",
        }

    def agents(self) -> list:
        agents = self.api.get(f"/api/companies/{self.company}/agents") or []
        return agents if isinstance(agents, list) else agents.get("agents", [])

    def instructions(self, agent_id: str) -> dict:
        return self.api.get(f"/api/agents/{agent_id}/instructions-bundle/file?path=AGENTS.md") or {}

    def snapshot(self) -> dict:
        snap = {}
        for agent in self.agents():
            entry = copy.deepcopy(agent)
            try:
                entry["_agentsMd"] = self.instructions(agent["id"]).get("content")
            except DeployError:
                entry["_agentsMd"] = None
            snap[agent_slug(agent)] = entry
        return snap

    def preview(self, version: str) -> dict:
        result = self.api.post("/api/companies/import/preview", self.import_body(version), timeout=600)
        if not isinstance(result, dict):
            raise DeployError("import preview returned no result")
        if result.get("errors"):
            raise DeployError(f"import preview errors: {result['errors']}")
        plans = (result.get("plan") or {}).get("agentPlans") or []
        unexpected = [f"{p.get('slug')}:{p.get('action')}" for p in plans if p.get("action") != "update"]
        if unexpected:
            # A new or skipped agent needs a person: grants, routes and secrets are wired by hand.
            raise DeployError(f"import would not just update agents ({', '.join(unexpected)}); deploy it by hand")
        return result

    def import_company(self, version: str) -> dict:
        result = self.api.post("/api/companies/import", self.import_body(version), timeout=900)
        if not isinstance(result, dict) or result.get("errors"):
            raise DeployError(f"import failed: {json.dumps(result)[:500] if result else 'no result'}")
        return result

    def fix_up(self, snapshot: dict, package: dict) -> None:
        """Puts back what an import into an existing company drops, and writes each AGENTS.md."""
        for agent in self.agents():
            slug = agent_slug(agent)
            before = snapshot.get(slug)
            if before is None:
                continue
            agent_id = agent["id"]
            patch = {}
            adapter = adapter_config_patch(
                before.get("adapterConfig") or {}, agent.get("adapterConfig") or {}, self.company, agent_id
            )
            if adapter:
                patch["adapterConfig"] = adapter
            wanted_runs = package["concurrency"].get(slug)
            runtime = copy.deepcopy(agent.get("runtimeConfig") or {})
            if wanted_runs and (runtime.get("heartbeat") or {}).get("maxConcurrentRuns") != wanted_runs:
                runtime.setdefault("heartbeat", {})["maxConcurrentRuns"] = wanted_runs
                patch["runtimeConfig"] = runtime
            if patch:
                self.api.patch(f"/api/agents/{agent_id}", patch)
            body = package["agents"].get(slug)
            if body is not None:
                self.write_instructions(agent_id, body)

    def write_instructions(self, agent_id: str, body: str) -> None:
        current = self.instructions(agent_id)
        if current.get("content") == body:
            return
        revision = (current.get("revision") or {}).get("id")
        self.api.put(
            f"/api/agents/{agent_id}/instructions-bundle/file",
            {"path": "AGENTS.md", "content": body, "baseRevisionId": revision},
        )

    def check_company(self, snapshot: dict, package: dict) -> None:
        problems = []
        live = {agent_slug(a): a for a in self.agents()}
        for slug, before in snapshot.items():
            agent = live.get(slug)
            if agent is None:
                problems.append(f"{slug}: missing after import")
                continue
            if agent.get("adapterType") != before.get("adapterType") and slug not in package["agents"]:
                problems.append(f"{slug}: adapter type changed")
            config = agent.get("adapterConfig") or {}
            for key in PRESERVED_KEYS:
                expected = expected_preserved(before.get("adapterConfig") or {}, key, self.company, agent["id"])
                if expected is not None and config.get(key) != expected:
                    problems.append(f"{slug}: adapterConfig.{key} not restored")
            wanted_runs = package["concurrency"].get(slug)
            got_runs = ((agent.get("runtimeConfig") or {}).get("heartbeat") or {}).get("maxConcurrentRuns")
            if wanted_runs and got_runs != wanted_runs:
                problems.append(f"{slug}: maxConcurrentRuns {got_runs}, package says {wanted_runs}")
            body = package["agents"].get(slug)
            if body is not None:
                content = self.instructions(agent["id"]).get("content")
                if content != body:
                    problems.append(f"{slug}: AGENTS.md {sha(content or '')} != package {sha(body)}")
        if problems:
            raise DeployError("; ".join(problems))

    def apply_company(self, version: str, snapshot: dict) -> dict:
        package = self.package_files(version)
        self.preview(version)
        self.import_company(version)
        self.fix_up(snapshot, package)
        self.check_company(snapshot, package)
        return package

    def deploy_company(self, state: dict) -> None:
        cstate = state.setdefault("company", {})
        current = cstate.get("deployed")
        if not current:
            raise DeployError("company.deployed is not set in the state file; run with --set-company-version")
        latest = self.latest_company_release()
        if not is_newer(latest, current):
            return
        if cstate.get("failed", {}).get(latest, 0) >= self.cfg["maxAttempts"]:
            log(f"company {latest} failed {self.cfg['maxAttempts']} times; skipping it until a newer release")
            return
        log(f"company {current} -> {latest}")
        if self.dry_run:
            self.package_files(latest)
            self.preview(latest)
            log("dry run: preview is clean")
            return
        if not self.wait_for_quiet():
            return
        snapshot = self.snapshot()
        self.backup(f"company-{current}-agents", snapshot)
        try:
            self.apply_company(latest, snapshot)
        except DeployError as err:
            log(f"company {latest} failed: {err}; rolling back to {current}")
            cstate.setdefault("failed", {})[latest] = cstate.get("failed", {}).get(latest, 0) + 1
            self.save_state(state)
            self.rollback_company(current, snapshot)
            raise
        cstate["deployed"] = latest
        cstate["deployedAt"] = dt.datetime.now(dt.timezone.utc).isoformat()
        self.save_state(state)
        log(f"company {latest} is live")

    def rollback_company(self, version: str, snapshot: dict) -> None:
        try:
            self.import_company(version)
            # Put every agent back exactly as it was, instructions included.
            live = {agent_slug(a): a for a in self.agents()}
            for slug, before in snapshot.items():
                agent = live.get(slug)
                if agent is None:
                    continue
                live_config = agent.get("adapterConfig") or {}
                adapter = {
                    key: value
                    for key, value in (before.get("adapterConfig") or {}).items()
                    if live_config.get(key) != value and REDACTED not in json.dumps(value)
                }
                patch = {"runtimeConfig": before.get("runtimeConfig") or {}}
                if adapter:
                    patch["adapterConfig"] = adapter
                self.api.patch(f"/api/agents/{agent['id']}", patch)
                if before.get("_agentsMd") is not None:
                    self.write_instructions(agent["id"], before["_agentsMd"])
            log(f"company rolled back to {version}")
        except DeployError as err:
            log(f"ROLLBACK FAILED for the company: {err}")
            raise

    # run ------------------------------------------------------------------------------------
    def run(self) -> int:
        state = self.load_state()
        failures = 0
        if self.cfg["deployPlugin"]:
            try:
                self.deploy_plugin(state)
            except DeployError as err:
                failures += 1
                log(f"plugin deploy error: {err}")
        if self.cfg["deployCompany"] and failures == 0:
            try:
                self.deploy_company(state)
            except DeployError as err:
                failures += 1
                log(f"company deploy error: {err}")
        return 1 if failures else 0


# ---------------------------------------------------------------------------------------------
# Pure helpers (unit tested)


def agent_slug(agent: dict) -> str:
    return agent.get("urlKey") or agent.get("slug") or (agent.get("name") or "").lower().replace(" ", "-")


def instruction_root(company: str, agent_id: str) -> str:
    return f"/paperclip/instances/default/companies/{company}/agents/{agent_id}/instructions"


def expected_preserved(before: dict, key: str, company: str, agent_id: str):
    if key == "env":
        return before.get("env")
    root = instruction_root(company, agent_id)
    managed = {
        "instructionsBundleMode": "managed",
        "instructionsEntryFile": "AGENTS.md",
        "instructionsRootPath": root,
        "instructionsFilePath": f"{root}/AGENTS.md",
    }
    return managed[key]


REDACTED = "***REDACTED***"


def adapter_config_patch(before: dict, after: dict, company: str, agent_id: str) -> dict:
    """The adapter config keys to PATCH (Paperclip merges them) after an import.

    - env (secret bindings) goes back to what it was, and the managed-instructions fields to the
      values a managed bundle needs.
    - Any other key the import dropped comes back from before: the package doesn't set it, so it
      was set on this instance on purpose. Values the API showed redacted can't be restored and
      are left out.
    """
    patch = {}
    for key, value in before.items():
        if key not in after and key not in PRESERVED_KEYS and REDACTED not in json.dumps(value):
            patch[key] = copy.deepcopy(value)
    for key in PRESERVED_KEYS:
        value = expected_preserved(before, key, company, agent_id)
        if value is not None and after.get(key) != value:
            if REDACTED in json.dumps(value):
                raise DeployError(f"adapterConfig.{key} of {agent_id} is redacted; cannot restore it")
            patch[key] = copy.deepcopy(value)
    return patch


def max_concurrent_runs(paperclip_yaml: str | None) -> dict:
    """agent slug -> runtime.heartbeat.maxConcurrentRuns from .paperclip.yaml (indent-based, no PyYAML)."""
    result: dict[str, int] = {}
    if not paperclip_yaml:
        return result
    in_agents, agent = False, None
    for line in paperclip_yaml.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        text = line.strip()
        if indent == 0:
            in_agents = text == "agents:"
            agent = None
        elif in_agents and indent == 2 and text.endswith(":"):
            agent = text[:-1]
        elif in_agents and agent and text.startswith("maxConcurrentRuns:"):
            result[agent] = int(text.split(":", 1)[1].strip())
    return result


# ---------------------------------------------------------------------------------------------


def load_config(path: str) -> dict:
    config = dict(DEFAULTS)
    if path and Path(path).exists():
        config.update(json.loads(Path(path).read_text()))
    return config


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--config", default=os.environ.get("CLIPONAUT_AUTODEPLOY_CONFIG", "/etc/cliponaut-autodeploy.json"))
    parser.add_argument("--dry-run", action="store_true", help="report what would be installed; change nothing")
    parser.add_argument("--status", action="store_true", help="print live and latest versions and exit")
    parser.add_argument("--set-company-version", help="record the company version that is live now")
    args = parser.parse_args(argv)

    config = load_config(args.config)
    lock_path = Path(os.path.expanduser(config["lockFile"]))
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_path, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log("another deploy is running")
            return 0
        deployer = Deployer(config, dry_run=args.dry_run or args.status)
        if args.set_company_version:
            if parse_version(args.set_company_version) is None:
                raise SystemExit("not a version")
            state = deployer.load_state()
            state.setdefault("company", {})["deployed"] = args.set_company_version.lstrip("v")
            deployer.dry_run = False
            deployer.save_state(state)
            log(f"company version recorded as {args.set_company_version}")
            return 0
        if args.status:
            state = deployer.load_state()
            print(json.dumps({
                "plugin": {"live": deployer.plugin_record().get("version"), "latest": deployer.latest_plugin_release()},
                "company": {"live": state.get("company", {}).get("deployed"), "latest": deployer.latest_company_release()},
                "running": len(deployer.running_runs()),
                "state": state,
            }, indent=2))
            return 0
        return deployer.run()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except DeployError as err:
        log(f"error: {err}")
        sys.exit(1)
