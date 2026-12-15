#!/bin/bash
# Runs only in a fresh, trusted provisioning VM.
set -euo pipefail
umask 022
test "$(uname -m)" = x86_64
useradd -m -u 10001 -U -s /bin/sh thirdeye
useradd -m -u 10002 -U -s /bin/sh source
install -d /app /rules /input /opt/thirdeye/cache
install -d -o thirdeye /out
cd /tmp/thirdeye-build
install -m 0444 extract.py /opt/thirdeye/extract.py
cp -R dist node_modules /app/
cp -R rules/. /rules/
chown -R root:root /app /rules /opt/thirdeye
chmod -R a+rX,go-w /app /rules /opt/thirdeye

sh install-binaries.sh manylinux

node_release=v22.24.0
node_archive=node-$node_release-linux-x64.tar.xz
curl -fsSLO "https://nodejs.org/dist/$node_release/$node_archive"
echo "d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2  $node_archive" | sha256sum -c -
tar xJf "$node_archive" --strip-components=2 "node-$node_release-linux-x64/bin/node"
install -m 0555 node /usr/local/bin/node

/usr/local/bin/trivy image --download-db-only --cache-dir /opt/thirdeye/cache
chmod -R a+rX,go-w /opt/thirdeye/cache
/usr/local/bin/opengrep --version | grep -F '1.33.1'
/usr/local/bin/trivy --version | grep -F '0.77.0'
test "$(/usr/local/bin/node -v)" = "$node_release"
# Exercise the compiled application before snapshotting. Synthetic I/O lives on tmpfs.
install -d /dev/shm/thirdeye/input/head
install -d -o thirdeye /dev/shm/thirdeye/out
cd /app
sudo -u thirdeye env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/thirdeye \
    TRIVY_CACHE_DIR=/opt/thirdeye/cache INPUT_DIR=/dev/shm/thirdeye/input OUT_DIR=/dev/shm/thirdeye/out \
    SEMGREP_SEND_METRICS=off OPENGREP_ENABLE_VERSION_CHECK=0 SCAN_REVISION=head JOB_ID=smoke /usr/local/bin/node dist/apps/scanner-runner/src/index.js
/usr/local/bin/node -e 'if(require("/dev/shm/thirdeye/out/results.json").status !== "SUCCESS") process.exit(1)'
rm -rf /dev/shm/thirdeye /tmp/thirdeye-build
