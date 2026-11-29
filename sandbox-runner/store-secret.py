#!/usr/bin/env python3
"""Stores the runner token as the SANDBOX_RUNNER_TOKEN company secret, without printing it.

Run with sudo on the Paperclip host (the token file is root-only):
  sudo PAPERCLIP_URL=http://127.0.0.1:3200 PAPERCLIP_BOARD_KEY_FILE=<file> python3 store-secret.py <company id>
Prints the secret id to use in the plugin's sandboxRunnerTokenRefs.
"""
import json
import os
import sys
import urllib.error
import urllib.request

company = sys.argv[1]
base = os.environ.get("PAPERCLIP_URL", "http://127.0.0.1:3200").rstrip("/")
board = open(os.environ["PAPERCLIP_BOARD_KEY_FILE"]).read().strip()
token = next(line.split("=", 1)[1].strip() for line in open("/etc/sandbox-runner/env")
             if line.startswith("SANDBOX_RUNNER_TOKEN="))


def call(method, path, body=None):
    request = urllib.request.Request(base + path, method=method,
                                     data=json.dumps(body).encode() if body else None,
                                     headers={"Authorization": "Bearer " + board,
                                              "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:300]


_, existing = call("GET", f"/api/companies/{company}/secrets")
items = existing if isinstance(existing, list) else []
found = [s for s in items if isinstance(s, dict) and s.get("name") == "SANDBOX_RUNNER_TOKEN"]
if found:
    print("exists", found[0]["id"])
    sys.exit(0)
status, created = call("POST", f"/api/companies/{company}/secrets",
                       {"name": "SANDBOX_RUNNER_TOKEN", "value": token,
                        "description": "Bearer token of the build sandbox runner"})
print(status, created.get("id") if isinstance(created, dict) else created)
