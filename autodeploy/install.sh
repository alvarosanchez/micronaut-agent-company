#!/bin/bash
# Installs the automatic deploys on the Paperclip host. Run with sudo from this directory:
#
#   sudo ./install.sh <company version that is live now, e.g. 4.0.59>
#
# Keeps an existing /etc/cliponaut-autodeploy.json. Check it with
#   sudo -u ubuntu python3 /opt/cliponaut-autodeploy/autodeploy.py --config /etc/cliponaut-autodeploy.json --status
set -euo pipefail
LIVE=${1:?usage: install.sh <live company version>}
install -d -o root -g root -m 755 /opt/cliponaut-autodeploy
install -o root -g root -m 755 autodeploy.py /opt/cliponaut-autodeploy/
[ -f /etc/cliponaut-autodeploy.json ] || install -o root -g root -m 644 example.json /etc/cliponaut-autodeploy.json
install -o root -g root -m 644 cliponaut-autodeploy.service cliponaut-autodeploy.timer /etc/systemd/system/
sudo -u ubuntu -H python3 /opt/cliponaut-autodeploy/autodeploy.py --config /etc/cliponaut-autodeploy.json \
  --set-company-version "$LIVE"
systemctl daemon-reload
systemctl enable --now cliponaut-autodeploy.timer
systemctl list-timers cliponaut-autodeploy.timer --no-pager
