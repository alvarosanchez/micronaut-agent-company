#!/usr/bin/env python3
"""Build sandbox runner for the Micronaut Agent Company.

Runs Gradle tasks of a micronaut-projects repository at one commit in a fresh Docker Sandboxes
(sbx) microVM, one run at a time, and keeps the results for 24 hours. The source is fetched on the
host from a blobless mirror and copied into the sandbox as a tar, so the sandbox needs no GitHub
access. Standard library only.

Endpoints (Bearer token required on both):
  POST /runs                  {repository, ref, tasks, tests?} -> 202 {runId}
  GET  /runs/<id>?wait=<sec>  -> run record; waits up to 240 s while queued or running

Configuration comes from the environment, see CONFIG below.
"""
import collections
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import subprocess
import sys
import tarfile
import threading
import time
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

CONFIG = {
    "host": os.environ.get("SANDBOX_RUNNER_HOST", "127.0.0.1"),
    "port": int(os.environ.get("SANDBOX_RUNNER_PORT", "18788")),
    "state_dir": os.environ.get("SANDBOX_RUNNER_STATE_DIR", "/var/lib/sandbox-runner/state"),
    "template": os.environ.get("SANDBOX_RUNNER_TEMPLATE", "micronaut-repro:jdk25"),
    "cpus": os.environ.get("SANDBOX_RUNNER_CPUS", "8"),
    "memory": os.environ.get("SANDBOX_RUNNER_MEMORY", "16g"),
    "timeout_sec": int(os.environ.get("SANDBOX_RUNNER_TIMEOUT_SEC", str(45 * 60))),
    "max_queued": int(os.environ.get("SANDBOX_RUNNER_MAX_QUEUED", "5")),
    "retention_sec": int(os.environ.get("SANDBOX_RUNNER_RETENTION_SEC", str(24 * 3600))),
    "sbx": os.environ.get("SANDBOX_RUNNER_SBX", "sbx"),
    "git": os.environ.get("SANDBOX_RUNNER_GIT", "git"),
}

REPOSITORY = re.compile(r"^micronaut-projects/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$")
REF = re.compile(r"^[0-9a-f]{40}$")
TASK = re.compile(r"^[A-Za-z0-9:_-]+$")
TEST = re.compile(r"^[A-Za-z0-9_.*$#-]+$")
RUN_ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MAX_BODY = 16 * 1024
MAX_ITEMS = 8
MAX_TASK_LEN = 200
MAX_TEST_LEN = 300
MAX_WAIT = 240
LOG_LINES = 300
LOG_BYTES = 64 * 1024
MAX_FAILED = 50
MAX_MESSAGE = 2000
MAX_SOURCE_TAR = 1024 * 1024 * 1024
MAX_RESULTS_TAR = 64 * 1024 * 1024
FINAL = ("passed", "failed", "error", "timeout")
# services.gradle.org redirects distribution downloads to GitHub release assets, which the sandbox
# cannot reach, so the runner fetches the wrapper's distribution on the host and streams it in.
GRADLE_DIST_URL = re.compile(r"^https://services\.gradle\.org/distributions/(gradle-[0-9][0-9A-Za-z.-]*-(?:bin|all)\.zip)$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
MAX_GRADLE_DIST = 512 * 1024 * 1024


class ValidationError(Exception):
    pass


def validate(body):
    if not isinstance(body, dict):
        raise ValidationError("body must be a JSON object")
    unknown = set(body) - {"repository", "ref", "tasks", "tests"}
    if unknown:
        raise ValidationError("unknown fields: " + ", ".join(sorted(unknown)))
    repository, ref = body.get("repository"), body.get("ref")
    if not isinstance(repository, str) or not REPOSITORY.match(repository) or ".." in repository:
        raise ValidationError("repository must be micronaut-projects/<name>")
    if not isinstance(ref, str) or not REF.match(ref):
        raise ValidationError("ref must be a 40-character lowercase commit SHA")

    def items(name, pattern, required, max_len):
        value = body.get(name, [])
        if not isinstance(value, list) or (required and not value) or len(value) > MAX_ITEMS:
            raise ValidationError(f"{name} must be a list of 1 to {MAX_ITEMS} strings" if required
                                  else f"{name} must be a list of at most {MAX_ITEMS} strings")
        for item in value:
            # A leading dash would be read as a Gradle option, so it is refused as well.
            if (not isinstance(item, str) or len(item) > max_len or not pattern.match(item)
                    or item.startswith("-")):
                raise ValidationError(f"invalid {name} entry")
        return list(value)

    return {"repository": repository, "ref": ref,
            "tasks": items("tasks", TASK, True, MAX_TASK_LEN), "tests": items("tests", TEST, False, MAX_TEST_LEN)}


def parse_wrapper_properties(text):
    """The wrapper's distribution (url, file name, sha256 or None), or None when it is not an
    official Gradle distribution the runner can provide."""
    props = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith(("#", "!")) or "=" not in line:
            continue
        key, value = line.split("=", 1)
        props[key.strip()] = value.strip().replace("\\:", ":").replace("\\=", "=")
    match = GRADLE_DIST_URL.match(props.get("distributionUrl", ""))
    if not match:
        return None
    checksum = props.get("distributionSha256Sum", "").lower() or None
    if checksum is not None and not SHA256.match(checksum):
        return None
    return props["distributionUrl"], match.group(1), checksum


def classify(exit_code, log_lines):
    """passed, failed, or error when Gradle never got to run the build (the wrapper or the JVM
    failed before it), which says nothing about the code and is worth retrying later."""
    if exit_code == 0:
        return "passed"
    text = "\n".join(log_lines)
    if "BUILD FAILED" in text or "FAILURE: Build failed" in text:
        return "failed"
    log_lines.append("runner: Gradle did not run the build; reporting an infrastructure error")
    return "error"


def gradle_args(tasks, tests):
    args = list(tasks)
    for test in tests:
        args += ["--tests", test]
    return args + ["--no-daemon", "--console=plain"]


def tail_log(lines):
    text = "\n".join(list(lines)[-LOG_LINES:])
    data = text.encode("utf-8", "replace")
    if len(data) > LOG_BYTES:
        data = data[-LOG_BYTES:]
        text = data.decode("utf-8", "ignore")
        text = text[text.find("\n") + 1:] if "\n" in text else text
    return text


def parse_test_results(tar_bytes):
    """Failed test cases from a tar of JUnit XML reports, read in memory only."""
    failed = []
    try:
        archive = tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:")
    except tarfile.TarError:
        return failed
    with archive:
        for member in archive:
            if len(failed) >= MAX_FAILED:
                break
            if not member.isreg() or not member.name.endswith(".xml") or member.size > 8 * 1024 * 1024:
                continue
            handle = archive.extractfile(member)
            if handle is None:
                continue
            try:
                root = ET.fromstring(handle.read())
            except ET.ParseError:
                continue
            for case in root.iter("testcase"):
                problem = case.find("failure")
                if problem is None:
                    problem = case.find("error")
                if problem is None:
                    continue
                message = problem.get("message") or (problem.text or "").strip()
                failed.append({
                    "test": f"{case.get('classname', '')}.{case.get('name', '')}"[:500],
                    "message": message[:MAX_MESSAGE],
                })
                if len(failed) >= MAX_FAILED:
                    break
    return failed


class SbxExecutor:
    """Runs one job: host fetch and archive, fresh sandbox, Gradle, results, sandbox removal."""

    def __init__(self, config):
        self.config = config
        self.mirrors = os.path.join(config["state_dir"], "mirrors")
        self.work = os.path.join(config["state_dir"], "work")

    def _git(self, mirror, *args, timeout=600, **kw):
        return subprocess.run([self.config["git"], "-C", mirror, *args], check=True, timeout=timeout,
                              stdout=kw.pop("stdout", subprocess.DEVNULL), stderr=subprocess.PIPE, **kw)

    def _source_tar(self, repository, ref, run_id):
        mirror = os.path.join(self.mirrors, repository + ".git")
        if not os.path.isdir(mirror):
            os.makedirs(os.path.dirname(mirror), exist_ok=True)
            subprocess.run([self.config["git"], "init", "-q", "--bare", mirror], check=True, timeout=60,
                           stderr=subprocess.PIPE)
            self._git(mirror, "remote", "add", "origin", f"https://github.com/{repository}.git")
            self._git(mirror, "config", "remote.origin.promisor", "true")
            self._git(mirror, "config", "remote.origin.partialclonefilter", "blob:none")
        self._git(mirror, "fetch", "-q", "--filter=blob:none", "--no-tags", "origin", ref)
        os.makedirs(self.work, exist_ok=True)
        path = os.path.join(self.work, run_id + ".tar")
        with open(path, "wb") as out:
            self._git(mirror, "archive", "--format=tar", ref, stdout=out, timeout=900)
        if os.path.getsize(path) > MAX_SOURCE_TAR:
            os.unlink(path)
            raise RuntimeError("source archive too large")
        return path

    def _gradle_distribution(self, repository, ref, log_lines):
        """Host path of the commit's Gradle distribution, downloaded and checksummed once, or None."""
        mirror = os.path.join(self.mirrors, repository + ".git")
        try:
            text = self._git(mirror, "show", f"{ref}:gradle/wrapper/gradle-wrapper.properties",
                             stdout=subprocess.PIPE, timeout=300).stdout.decode("utf-8", "replace")
        except subprocess.CalledProcessError:
            return None
        parsed = parse_wrapper_properties(text)
        if parsed is None:
            log_lines.append("runner: the wrapper names no official Gradle distribution; Gradle downloads it itself")
            return None
        url, file_name, checksum = parsed
        dists = os.path.join(self.config["state_dir"], "gradle-dists")
        path = os.path.join(dists, file_name)
        if os.path.exists(path):
            return path
        os.makedirs(dists, exist_ok=True)
        expected = checksum or urlopen(Request(url + ".sha256"), timeout=60).read().decode().strip().lower()
        if not SHA256.match(expected):
            raise RuntimeError("no usable checksum for " + file_name)
        digest = hashlib.sha256()
        tmp = path + ".part"
        with urlopen(Request(url), timeout=600) as response, open(tmp, "wb") as out:
            size = 0
            while True:
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_GRADLE_DIST:
                    raise RuntimeError("Gradle distribution too large")
                digest.update(chunk)
                out.write(chunk)
        if digest.hexdigest() != expected:
            os.unlink(tmp)
            raise RuntimeError("checksum mismatch for " + file_name)
        os.replace(tmp, path)
        return path

    def _sbx(self, *args, timeout=300, check=True, **kw):
        return subprocess.run([self.config["sbx"], "--no-input", *args], check=check, timeout=timeout,
                              stdin=subprocess.DEVNULL, **kw)

    def run(self, run_id, spec, log_lines, deadline):
        """Returns (status, exitCode, failedTests)."""
        name = "sr-" + run_id.lower()[:40]
        source = None
        try:
            try:
                source = self._source_tar(spec["repository"], spec["ref"], run_id)
            except subprocess.CalledProcessError as e:
                log_lines.append("runner: fetching the commit failed: "
                                 + e.stderr.decode("utf-8", "replace")[-500:].strip())
                return "error", None, []
            self._sbx("create", "--name", name, "--cpus", self.config["cpus"], "--memory",
                      self.config["memory"], "--pull", "never", "-t", self.config["template"],
                      "--skills", "off", "--no-progress", "shell",
                      stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            # The source tar is streamed in on stdin, so no host file is shared with the sandbox.
            with open(source, "rb") as tar_in:
                subprocess.run([self.config["sbx"], "--no-input", "exec", "-i", name, "sh", "-c",
                                'mkdir -p "$HOME/w" && tar xf - -C "$HOME/w"'],
                               check=True, timeout=600, stdin=tar_in,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            try:
                dist = self._gradle_distribution(spec["repository"], spec["ref"], log_lines)
            except (OSError, RuntimeError) as e:
                log_lines.append(f"runner: providing the Gradle distribution failed: {e}")
                return "error", None, []
            if dist:
                # The wrapper then installs from this file instead of downloading it.
                with open(dist, "rb") as zip_in:
                    subprocess.run([self.config["sbx"], "--no-input", "exec", "-i", name, "sh", "-c",
                                    'mkdir -p "$HOME/.gradle-dists" && cat > "$HOME/.gradle-dists/$1" && '
                                    'sed -i "s|^distributionUrl=.*|distributionUrl=file\\\\:$HOME/.gradle-dists/$1|" '
                                    '"$HOME/w/gradle/wrapper/gradle-wrapper.properties"',
                                    "dist", os.path.basename(dist)],
                                   check=True, timeout=600, stdin=zip_in,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return "timeout", None, []
            command = [self.config["sbx"], "--no-input", "exec", "-e", "JAVA_HOME=/opt/jdk",
                       "-e", "GRAALVM_HOME=/opt/graalvm", name, "sh", "-c",
                       'cd "$HOME/w" && export PATH="$JAVA_HOME/bin:$PATH" && exec ./gradlew "$@"', "gradle",
                       *gradle_args(spec["tasks"], spec["tests"])]
            proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT)
            timer = threading.Timer(remaining, proc.kill)
            timer.start()
            try:
                for raw in proc.stdout:
                    log_lines.append(raw.decode("utf-8", "replace").rstrip("\n")[:4000])
                code = proc.wait()
            finally:
                timer.cancel()
            if time.monotonic() >= deadline:
                log_lines.append("runner: the 45-minute limit was reached")
                return "timeout", None, []
            failed = self._results(name)
            return classify(code, log_lines), code, failed
        except subprocess.TimeoutExpired:
            log_lines.append("runner: a sandbox step timed out")
            return "error", None, []
        except subprocess.CalledProcessError as e:
            detail = (e.stderr or b"").decode("utf-8", "replace")[-500:].strip()
            log_lines.append(f"runner: sandbox step failed ({e.cmd[2] if len(e.cmd) > 2 else 'sbx'}): {detail}")
            return "error", None, []
        finally:
            if source and os.path.exists(source):
                os.unlink(source)
            self._sbx("rm", "-f", name, check=False, timeout=300,
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def _results(self, name):
        script = ('cd "$HOME/w" && find . -type f -path "*/build/test-results/*" -name "*.xml" -size -8M '
                  '| head -n 5000 | tar cf - -T - 2>/dev/null')
        try:
            proc = subprocess.Popen([self.config["sbx"], "--no-input", "exec", name, "sh", "-c", script],
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            data = proc.stdout.read(MAX_RESULTS_TAR)
            proc.kill()
            proc.wait(timeout=60)
        except (OSError, subprocess.TimeoutExpired):
            return []
        return parse_test_results(data)


class Runner:
    def __init__(self, config, executor):
        self.config = config
        self.executor = executor
        self.lock = threading.Condition()
        self.queue = collections.deque()
        self.runs = {}
        self.runs_dir = os.path.join(config["state_dir"], "runs")
        os.makedirs(self.runs_dir, exist_ok=True)
        self._load()

    def _load(self):
        for entry in os.listdir(self.runs_dir):
            if not entry.endswith(".json"):
                continue
            try:
                with open(os.path.join(self.runs_dir, entry)) as f:
                    record = json.load(f)
            except (OSError, ValueError):
                continue
            if record.get("status") not in FINAL:
                record.update(status="error", logTail="runner: the runner restarted before this run finished")
                self._save(record)
            self.runs[record["runId"]] = record

    def _save(self, record):
        path = os.path.join(self.runs_dir, record["runId"] + ".json")
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(record, f)
        os.replace(tmp, path)

    def _public(self, record):
        return {k: record.get(k) for k in
                ("runId", "status", "exitCode", "durationSec", "failedTests", "logTail")}

    def submit(self, spec):
        with self.lock:
            if len(self.queue) >= self.config["max_queued"]:
                return None
            run_id = secrets.token_urlsafe(12).replace("_", "x").replace("-", "y")
            record = {"runId": run_id, "status": "queued", "exitCode": None, "durationSec": None,
                      "failedTests": [], "logTail": "", "spec": spec, "createdAt": time.time()}
            self.runs[run_id] = record
            self._save(record)
            self.queue.append(run_id)
            self.lock.notify_all()
            return run_id

    def get(self, run_id, wait):
        end = time.monotonic() + wait
        with self.lock:
            while True:
                record = self.runs.get(run_id)
                if record is None:
                    return None
                remaining = end - time.monotonic()
                if record["status"] in FINAL or remaining <= 0:
                    return self._public(record)
                self.lock.wait(remaining)

    def purge(self):
        cutoff = time.time() - self.config["retention_sec"]
        with self.lock:
            for run_id, record in list(self.runs.items()):
                if record["status"] in FINAL and record.get("createdAt", 0) < cutoff:
                    del self.runs[run_id]
                    try:
                        os.unlink(os.path.join(self.runs_dir, run_id + ".json"))
                    except OSError:
                        pass

    def worker(self):
        while True:
            with self.lock:
                while not self.queue:
                    self.lock.wait(600)
                    self.purge()
                run_id = self.queue.popleft()
                record = self.runs[run_id]
                record["status"] = "running"
                self._save(record)
                self.lock.notify_all()
            spec = record["spec"]
            log_lines = collections.deque(maxlen=LOG_LINES * 4)
            started = time.monotonic()
            try:
                status, code, failed = self.executor.run(run_id, spec, log_lines,
                                                         started + self.config["timeout_sec"])
            except Exception as e:  # noqa: BLE001 - one bad run must not stop the worker
                log_lines.append(f"runner: internal error: {type(e).__name__}")
                status, code, failed = "error", None, []
            duration = int(round(time.monotonic() - started))
            with self.lock:
                record.update(status=status, exitCode=code, durationSec=duration,
                              failedTests=failed[:MAX_FAILED], logTail=tail_log(log_lines))
                self._save(record)
                self.lock.notify_all()
            print(json.dumps({"runId": run_id, "repository": spec["repository"], "ref": spec["ref"],
                              "tasks": spec["tasks"], "tests": spec["tests"], "status": status,
                              "exitCode": code, "durationSec": duration, "failedTests": len(failed)}),
                  flush=True)
            self.purge()


def make_handler(runner, token):
    expected = ("Bearer " + token).encode()

    class Handler(BaseHTTPRequestHandler):
        server_version = "sandbox-runner"
        sys_version = ""

        def log_message(self, *args):  # one journal line per run only
            pass

        def _send(self, code, payload):
            data = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self):
            given = (self.headers.get("Authorization") or "").encode()
            if hmac.compare_digest(given, expected):
                return True
            self._send(401, {"error": "unauthorized"})
            return False

        def do_POST(self):
            if urlsplit(self.path).path != "/runs":
                return self._send(404, {"error": "not found"})
            if not self._authorized():
                return
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = -1
            if length <= 0 or length > MAX_BODY:
                return self._send(400, {"error": "body required, at most 16 KiB"})
            try:
                spec = validate(json.loads(self.rfile.read(length)))
            except ValueError:
                return self._send(400, {"error": "body must be JSON"})
            except ValidationError as e:
                return self._send(400, {"error": str(e)})
            run_id = runner.submit(spec)
            if run_id is None:
                return self._send(429, {"error": "queue full"})
            self._send(202, {"runId": run_id})

        def do_GET(self):
            parts = urlsplit(self.path)
            match = re.fullmatch(r"/runs/([^/]+)", parts.path)
            if not match:
                return self._send(404, {"error": "not found"})
            if not self._authorized():
                return
            run_id = match.group(1)
            if not RUN_ID.match(run_id):
                return self._send(404, {"error": "not found"})
            try:
                wait = int((parse_qs(parts.query).get("wait") or ["0"])[0])
            except ValueError:
                return self._send(400, {"error": "wait must be an integer"})
            record = runner.get(run_id, max(0, min(wait, MAX_WAIT)))
            if record is None:
                return self._send(404, {"error": "not found"})
            self._send(200, record)

        def _refuse(self):
            self._send(405, {"error": "method not allowed"})

        do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = _refuse

    return Handler


def main():
    token = os.environ.get("SANDBOX_RUNNER_TOKEN", "")
    if len(token) < 32:
        print("SANDBOX_RUNNER_TOKEN must be set (at least 32 characters)", file=sys.stderr)
        return 2
    os.umask(0o077)
    runner = Runner(CONFIG, SbxExecutor(CONFIG))
    threading.Thread(target=runner.worker, daemon=True).start()
    server = ThreadingHTTPServer((CONFIG["host"], CONFIG["port"]), make_handler(runner, token))
    server.daemon_threads = True
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
