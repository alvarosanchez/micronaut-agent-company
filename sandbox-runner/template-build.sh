#!/bin/bash
# Builds the micronaut-repro sbx template: JDK 25 (Temurin), GraalVM Community for JDK 25 (for
# nativeTest, at /opt/graalvm) + Gradle cache warmed by micronaut-serialization's compileTestJava. Run as the runner user; logs to $HOME/template-build.log.
LOG=$HOME/template-build.log
: > "$LOG"
log() { echo "$@" >> "$LOG"; }

t0=$(date +%s)
sbx --no-input create --name tmpl-build --cpus 8 --memory 16g --skills off --no-progress shell >> "$LOG" 2>&1 || { log CREATE_FAILED; exit 1; }
# The JDK download and the warm-up clone are allowed for this build sandbox only.
sbx policy allow network --sandbox tmpl-build "api.adoptium.net:443,objects.githubusercontent.com:443,release-assets.githubusercontent.com:443,github.com:443,codeload.github.com:443" >> "$LOG" 2>&1

sbx exec tmpl-build sh -c '
set -e
sudo mkdir -p /opt/jdk
curl -fsSL https://api.adoptium.net/v3/binary/latest/25/ga/linux/x64/jdk/hotspot/normal/eclipse | sudo tar xz -C /opt/jdk --strip-components=1
/opt/jdk/bin/java -version 2>&1 | grep -v JAVA_TOOL | head -1
echo "export JAVA_HOME=/opt/jdk; export PATH=/opt/jdk/bin:\$PATH" >> ~/.profile
' >> "$LOG" 2>&1 || { log JDK_FAILED; exit 2; }

# native-image links with the system C toolchain: gcc, the C library headers and zlib. The Debian
# package hosts are allowed for this build sandbox only, like the downloads above.
sbx policy allow network --sandbox tmpl-build "deb.debian.org:80,deb.debian.org:443,dhi.io:80,dhi.io:443" >> "$LOG" 2>&1
sbx exec tmpl-build sh -c '
set -e
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends gcc libc6-dev zlib1g-dev
gcc --version | head -1
' >> "$LOG" 2>&1 || { log TOOLCHAIN_FAILED; exit 4; }

# GraalVM Community, latest JDK 25 release: native-image for nativeTest. GRAALVM_HOME points to it
# in every run; JAVA_HOME stays Temurin.
sbx exec tmpl-build sh -c '
set -e
tag=$(git ls-remote --tags --refs https://github.com/graalvm/graalvm-ce-builds.git "refs/tags/jdk-25*" | sed "s|.*refs/tags/||" | grep -E "^jdk-25(\.[0-9]+)*\$" | sort -V | tail -1)
version=${tag#jdk-}
sudo mkdir -p /opt/graalvm
curl -fsSL "https://github.com/graalvm/graalvm-ce-builds/releases/download/$tag/graalvm-community-jdk-${version}_linux-x64_bin.tar.gz" | sudo tar xz -C /opt/graalvm --strip-components=1
/opt/graalvm/bin/native-image --version | head -1
' >> "$LOG" 2>&1 || { log GRAALVM_FAILED; exit 3; }
t1=$(date +%s)

sbx exec tmpl-build sh -c '
cd ~ && git clone -q --depth 1 https://github.com/micronaut-projects/micronaut-serialization.git
cd micronaut-serialization
JAVA_HOME=/opt/jdk PATH=/opt/jdk/bin:$PATH ./gradlew --console=plain -Dscan=false compileTestJava
' >> "$LOG" 2>&1
log "WARM_EXIT=$?"
t2=$(date +%s)

sbx exec tmpl-build sh -c '
cd ~/micronaut-serialization && JAVA_HOME=/opt/jdk ./gradlew --stop >/dev/null 2>&1
cd ~ && rm -rf micronaut-serialization
du -sh ~/.gradle /opt/jdk /opt/graalvm
' >> "$LOG" 2>&1
sbx stop tmpl-build >> "$LOG" 2>&1
sbx template save tmpl-build micronaut-repro:jdk25 >> "$LOG" 2>&1
log "SAVE_EXIT=$?"
t3=$(date +%s)
log "TIMES create+jdk+graalvm=$((t1-t0))s warm=$((t2-t1))s save=$((t3-t2))s"
sbx rm -f tmpl-build >> "$LOG" 2>&1
sbx template ls >> "$LOG" 2>&1
log BUILD_DONE
