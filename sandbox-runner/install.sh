#!/bin/bash
# Installs the build sandbox runner on the Paperclip host. Run with sudo from this directory:
#
#   sudo ./install.sh <docker network of the Paperclip server container>
#
# The runner listens on that network's gateway address, port SANDBOX_RUNNER_PORT (default 18788),
# and one ufw rule lets only that network's subnet reach it. The Bearer token is generated here
# into /etc/sandbox-runner/env (root, 0600) and never printed.
set -euo pipefail
NETWORK=${1:?usage: install.sh <docker network>}
PORT=${SANDBOX_RUNNER_PORT:-18788}
GATEWAY=$(docker network inspect "$NETWORK" --format '{{(index .IPAM.Config 0).Gateway}}')
SUBNET=$(docker network inspect "$NETWORK" --format '{{(index .IPAM.Config 0).Subnet}}')
BRIDGE=$(docker network inspect "$NETWORK" --format '{{index .Options "com.docker.network.bridge.name"}}')
[ -n "$BRIDGE" ] && [ "$BRIDGE" != "<no value>" ] || BRIDGE="br-$(docker network inspect "$NETWORK" --format '{{.Id}}' | cut -c1-12)"
ip -br addr show "$BRIDGE" | grep -q "$GATEWAY/" || { echo "bridge $BRIDGE does not hold $GATEWAY" >&2; exit 1; }

id sandbox-runner >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/sandbox-runner \
  --shell /usr/sbin/nologin --groups kvm sandbox-runner
chmod 750 /var/lib/sandbox-runner
install -d -o root -g root -m 755 /opt/sandbox-runner
install -o root -g root -m 755 sandbox_runner.py setup-sbx.sh template-build.sh /opt/sandbox-runner/
install -d -o root -g root -m 700 /etc/sandbox-runner
if [ ! -f /etc/sandbox-runner/env ]; then
  umask 077
  { echo "SANDBOX_RUNNER_HOST=$GATEWAY"; echo "SANDBOX_RUNNER_PORT=$PORT"
    echo "SANDBOX_RUNNER_TOKEN=$(python3 -c 'import secrets;print(secrets.token_urlsafe(48))')"; } > /etc/sandbox-runner/env
fi
chmod 600 /etc/sandbox-runner/env
install -o root -g root -m 644 sandbox-runner.service /etc/systemd/system/sandbox-runner.service
systemctl daemon-reload
ufw allow in on "$BRIDGE" from "$SUBNET" to "$GATEWAY" port "$PORT" proto tcp \
  comment "Build sandbox runner for Paperclip agents" >/dev/null
echo "Installed. Runner URL for the plugin: http://$GATEWAY:$PORT"
echo "Next: sudo -u sandbox-runner -H sbx login, then sudo -u sandbox-runner -H /opt/sandbox-runner/setup-sbx.sh"
