import io
import json
import tarfile
import unittest
from pathlib import Path
from unittest import mock

import autodeploy as ad

ROOT = Path(__file__).resolve().parent.parent
COMPANY = "c1"


class Helpers(unittest.TestCase):
    def test_versions(self):
        self.assertTrue(ad.is_newer("0.52.1", "0.52.0"))
        self.assertTrue(ad.is_newer("v4.0.60", "4.0.59"))
        self.assertTrue(ad.is_newer("0.53.0", "0.53.0-rc.1"))
        self.assertFalse(ad.is_newer("0.52.0", "0.52.0"))
        self.assertFalse(ad.is_newer("0.9.0", "0.10.0"))
        self.assertFalse(ad.is_newer(None, "1.0.0"))
        self.assertFalse(ad.is_newer("garbage", "1.0.0"))

    def test_strip_frontmatter(self):
        self.assertEqual(ad.strip_frontmatter("---\nname: x\n---\n\n# Body\n"), "# Body\n")
        self.assertEqual(ad.strip_frontmatter("# No frontmatter\n"), "# No frontmatter\n")

    def test_max_concurrent_runs_reads_the_package(self):
        runs = ad.max_concurrent_runs((ROOT / ".paperclip.yaml").read_text())
        self.assertEqual(runs["reviewer"], 2)
        self.assertEqual(runs["engineer"], 1)
        self.assertEqual(set(runs), {p.name for p in (ROOT / "agents").iterdir()})

    def test_adapter_patch_restores_deployment_wiring(self):
        root = ad.instruction_root(COMPANY, "a1")
        before = {
            "model": "old",
            "env": {"CLAUDE_CODE_OAUTH_TOKEN": {"type": "secret_ref", "secretId": "s1"}},
            "instructionsBundleMode": "managed",
            "instructionsEntryFile": "AGENTS.md",
            "instructionsRootPath": root,
            "instructionsFilePath": root + "/AGENTS.md",
            "paperclipSkillSync": {"desiredSkills": ["x"]},
        }
        after = {"model": "new", "command": "claude"}
        patch = ad.adapter_config_patch(before, after, COMPANY, "a1")
        self.assertEqual(patch["env"], before["env"])
        self.assertEqual(patch["instructionsFilePath"], root + "/AGENTS.md")
        self.assertEqual(patch["paperclipSkillSync"], {"desiredSkills": ["x"]})
        self.assertNotIn("model", patch, "the package's model wins")

    def test_adapter_patch_is_empty_when_nothing_was_dropped(self):
        root = ad.instruction_root(COMPANY, "a1")
        config = {
            "model": "m",
            "instructionsBundleMode": "managed",
            "instructionsEntryFile": "AGENTS.md",
            "instructionsRootPath": root,
            "instructionsFilePath": root + "/AGENTS.md",
        }
        self.assertEqual(ad.adapter_config_patch(config, dict(config), COMPANY, "a1"), {})

    def test_adapter_patch_skips_redacted_values_and_refuses_redacted_env(self):
        before = {"apiKey": ad.REDACTED}
        self.assertNotIn("apiKey", ad.adapter_config_patch(before, {}, COMPANY, "a1"))
        with self.assertRaises(ad.DeployError):
            ad.adapter_config_patch({"env": {"K": {"type": "plain", "value": ad.REDACTED}}}, {}, COMPANY, "a1")


class FakeApi:
    """Paperclip stand-in: agents, instructions bundles, plugin, live runs."""

    def __init__(self):
        root = ad.instruction_root(COMPANY, "a1")
        self.agents = {
            "a1": {
                "id": "a1", "urlKey": "reviewer", "adapterType": "codex_local",
                "adapterConfig": {
                    "model": "m", "instructionsBundleMode": "managed", "instructionsEntryFile": "AGENTS.md",
                    "instructionsRootPath": root, "instructionsFilePath": root + "/AGENTS.md",
                },
                "runtimeConfig": {"heartbeat": {"enabled": False, "maxConcurrentRuns": 2}},
            }
        }
        self.files = {"a1": "old body\n"}
        self.revision = 1
        self.calls = []
        self.import_breaks = False

    def request(self, method, path, body=None, timeout=0):
        self.calls.append((method, path))
        if path.endswith("/agents") and method == "GET":
            return json.loads(json.dumps(list(self.agents.values())))
        if "/instructions-bundle/file" in path:
            agent = path.split("/")[3]
            if method == "GET":
                return {"content": self.files[agent], "revision": {"id": f"r{self.revision}"}}
            assert body["baseRevisionId"] == f"r{self.revision}"
            self.files[agent] = body["content"]
            self.revision += 1
            return {}
        if path.startswith("/api/agents/") and method == "PATCH":
            agent = self.agents[path.split("/")[3]]
            agent["adapterConfig"].update(body.get("adapterConfig", {}))
            if "runtimeConfig" in body:
                agent["runtimeConfig"] = body["runtimeConfig"]
            return agent
        if path == "/api/companies/import/preview":
            return {"errors": [], "plan": {"agentPlans": [{"slug": "reviewer", "action": "update"}]}}
        if path == "/api/companies/import":
            # Paperclip drops the managed-instructions fields and resets runtime to the package's.
            agent = self.agents["a1"]
            agent["adapterConfig"] = {"model": "m2"}
            agent["runtimeConfig"] = {"heartbeat": {"maxConcurrentRuns": 1}}
            if self.import_breaks:
                self.files["a1"] = "broken"
            return {"agents": [{"slug": "reviewer", "id": "a1", "action": "updated"}], "errors": []}
        raise AssertionError(f"unexpected {method} {path}")

    get = lambda self, p, **kw: self.request("GET", p, **kw)
    post = lambda self, p, b, **kw: self.request("POST", p, b, **kw)
    patch = lambda self, p, b, **kw: self.request("PATCH", p, b, **kw)
    put = lambda self, p, b, **kw: self.request("PUT", p, b, **kw)


def tarball(files):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo(f"micronaut-agent-company-4.0.60/{name}")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class CompanyDeploy(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        auth = Path(self.tmp.name) / "auth.json"
        auth.write_text(json.dumps({"credentials": {"x": {"token": "t"}}}))
        cfg = dict(ad.DEFAULTS, companyId=COMPANY, pluginId="p1", authFile=str(auth), authKey="x",
                   stateFile=str(Path(self.tmp.name) / "state.json"), backupDir=str(Path(self.tmp.name) / "b"))
        self.deployer = ad.Deployer(cfg)
        self.api = FakeApi()
        self.deployer.api = self.api
        self.tar = tarball({
            "agents/reviewer/AGENTS.md": "---\nname: Reviewer\n---\n\nnew body\n",
            ".paperclip.yaml": "agents:\n  reviewer:\n    runtime:\n      heartbeat:\n        maxConcurrentRuns: 2\n",
        })

    def tearDown(self):
        self.tmp.cleanup()

    def test_import_then_fix_ups(self):
        with mock.patch.object(ad, "fetch_bytes", return_value=self.tar):
            snapshot = self.deployer.snapshot()
            self.deployer.apply_company("4.0.60", snapshot)
        agent = self.api.agents["a1"]
        self.assertEqual(agent["adapterConfig"]["model"], "m2")
        self.assertEqual(agent["adapterConfig"]["instructionsBundleMode"], "managed")
        self.assertEqual(agent["runtimeConfig"]["heartbeat"]["maxConcurrentRuns"], 2)
        self.assertEqual(self.api.files["a1"], "new body\n")

    def test_failed_check_rolls_back(self):
        state = {"company": {"deployed": "4.0.59"}}
        with mock.patch.object(ad, "fetch_bytes", return_value=self.tar), \
             mock.patch.object(ad, "fetch_json", return_value={"tag_name": "v4.0.60"}), \
             mock.patch.object(self.deployer, "running_runs", return_value=[]), \
             mock.patch.object(self.deployer, "check_company", side_effect=ad.DeployError("boom")):
            with self.assertRaises(ad.DeployError):
                self.deployer.deploy_company(state)
        self.assertEqual(state["company"]["deployed"], "4.0.59")
        self.assertEqual(state["company"]["failed"], {"4.0.60": 1})
        agent = self.api.agents["a1"]
        self.assertEqual(self.api.files["a1"], "old body\n", "AGENTS.md restored")
        self.assertEqual(agent["runtimeConfig"]["heartbeat"]["maxConcurrentRuns"], 2)
        self.assertEqual(agent["adapterConfig"]["instructionsBundleMode"], "managed")
        imports = [c for c in self.api.calls if c[1] == "/api/companies/import"]
        self.assertEqual(len(imports), 2, "the new version, then the previous one")

    def test_waits_for_running_runs_and_gives_up(self):
        self.deployer.cfg = dict(self.deployer.cfg, maxWaitMinutes=0, pollSeconds=0)
        with mock.patch.object(self.deployer, "running_runs", return_value=[{"status": "running"}]):
            self.assertFalse(self.deployer.wait_for_quiet())

    def test_new_agents_need_a_person(self):
        self.api.request = mock.Mock(return_value={"errors": [], "plan": {"agentPlans": [{"slug": "x", "action": "create"}]}})
        with self.assertRaisesRegex(ad.DeployError, "by hand"):
            self.deployer.preview("4.0.60")


class PluginDeploy(unittest.TestCase):
    def make(self, upgrade_ok):
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        auth = Path(self.tmp.name) / "auth.json"
        auth.write_text(json.dumps({"credentials": {"x": {"token": "t"}}}))
        cfg = dict(ad.DEFAULTS, companyId=COMPANY, pluginId="p1", authFile=str(auth), authKey="x",
                   stateFile=str(Path(self.tmp.name) / "state.json"), backupDir=str(Path(self.tmp.name) / "b"))
        deployer = ad.Deployer(cfg)
        plugin = {"version": "0.52.0", "status": "ready"}

        def request(method, path, body=None, timeout=0):
            if path == "/api/plugins/p1":
                return dict(plugin)
            if path.startswith("/api/plugins/p1/config"):
                return {"configJson": {"a": 1}}
            if path == "/api/plugins/p1/health":
                return {"healthy": True}
            if path == "/api/plugins/p1/upgrade":
                plugin["version"] = body["version"]
                plugin["status"] = "ready" if upgrade_ok or body["version"] == "0.52.0" else "error"
                return dict(plugin)
            raise AssertionError(path)

        api = mock.Mock()
        api.get = lambda p, **kw: request("GET", p)
        api.post = lambda p, b, **kw: request("POST", p, b)
        deployer.api = api
        deployer.cfg["maxWaitMinutes"] = 0
        return deployer, plugin

    def tearDown(self):
        self.tmp.cleanup()

    def run_deploy(self, deployer, state):
        with mock.patch.object(deployer, "latest_plugin_release", return_value="0.52.1"), \
             mock.patch.object(deployer, "running_runs", return_value=[]), \
             mock.patch.object(ad.time, "sleep"), mock.patch.object(ad.time, "monotonic", side_effect=range(0, 10**6, 100)):
            deployer.deploy_plugin(state)

    def test_upgrade(self):
        deployer, plugin = self.make(True)
        state = {}
        self.run_deploy(deployer, state)
        self.assertEqual(plugin["version"], "0.52.1")
        self.assertEqual(state["plugin"]["deployed"], "0.52.1")

    def test_failed_upgrade_rolls_back(self):
        deployer, plugin = self.make(False)
        state = {}
        with self.assertRaises(ad.DeployError):
            self.run_deploy(deployer, state)
        self.assertEqual(plugin, {"version": "0.52.0", "status": "ready"})
        self.assertEqual(state["plugin"]["failed"], {"0.52.1": 1})


if __name__ == "__main__":
    unittest.main()
