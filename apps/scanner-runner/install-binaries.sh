#!/bin/sh
set -eu
test "$(uname -m)" = x86_64
case "$1" in
    musllinux) digest=aa03c3bfff105dc122cbbe6e239dc39a5cae486f1837bba3af7a16bca173f8d6 ;;
    manylinux) digest=46e8133cc490f9f50518061590ce2f6be5a08afaeda034471c0ceda4b3899808 ;;
    *) exit 2 ;;
esac
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cd "$stage"
curl -fsSLo opengrep "https://github.com/opengrep/opengrep/releases/download/v1.33.1/opengrep_${1}_x86"
curl -fsSLo trivy.tgz https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz
echo "$digest  opengrep" | sha256sum -c -
echo "c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6  trivy.tgz" | sha256sum -c -
tar xzf trivy.tgz trivy
install -m 0555 opengrep trivy /usr/local/bin/
