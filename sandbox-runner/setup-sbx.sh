#!/bin/bash
# Run as the runner user (sudo -u sandbox-runner -H /opt/sandbox-runner/setup-sbx.sh) after
# `sbx login`. Turns off everything a build does not need, sets a deny-all network policy that
# allows only the Maven and Gradle repositories, then builds the template. Logs to
# $HOME/setup-sbx.log. Safe to run again to rebuild the template.
exec >> "$HOME/setup-sbx.log" 2>&1
set -x
for kv in sandbox.fuse=false ssh.agentForwardingEnabled=false telemetry.disabled=true browser.enabled=false \
          clipboard.textCopy=false clipboard.imagePaste=false; do
  sbx --no-input settings set "${kv%%=*}" "${kv#*=}"
done
sbx --no-input daemon restart
sbx --no-input policy init deny-all
sbx --no-input policy allow network "repo.maven.apache.org:443,repo1.maven.org:443,plugins.gradle.org:443,plugins-artifacts.gradle.org:443,services.gradle.org:443,downloads.gradle.org:443"
sbx --no-input policy ls
set +x
bash "$(dirname "$0")/template-build.sh"
echo SETUP_DONE
