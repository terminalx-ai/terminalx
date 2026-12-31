#!/usr/bin/env bash
# Points apt at the Azure mirror of the Ubuntu archive, with archive.ubuntu.com
# and security.ubuntu.com behind it, before a CI job installs packages. Run as root on a hosted runner.
#
# The runner image's sources read their mirror from /etc/apt/apt-mirrors.txt.
# On a runner in an AWS region that file names the EC2 mirror, which served
# 91 MB in 23 to 25 minutes (64 kB/s) where the Azure mirror took 5 s for the
# same files in the same run (docs/CI-RUNNERS-MEASUREMENTS.md). apt leaves a
# mirror only on an error, never for being slow, so no retry or stall limit
# helped. Every mirror serves the same signed archive, and apt checks what it
# downloads against that signature as before.
set -euo pipefail

mirrors=/etc/apt/apt-mirrors.txt
if ! [ -f "$mirrors" ]; then
  echo "no $mirrors on this runner: apt's sources are left as they are"
  exit 0
fi
echo "$mirrors was:"
cat "$mirrors"
# Use HTTPS for all mirrors so package metadata/indices are transport-protected.
# Ubuntu ARM64 packages are hosted on ports.ubuntu.com rather than archive.ubuntu.com.
arch=$(dpkg --print-architecture 2>/dev/null || uname -m)
if [ "$arch" = "arm64" ] || [ "$arch" = "aarch64" ]; then
  printf '%s\tpriority:1\n' https://ports.ubuntu.com/ubuntu-ports/ > "$mirrors"
else
  printf '%s\tpriority:1\n%s\tpriority:2\n%s\tpriority:3\n' https://azure.archive.ubuntu.com/ubuntu/ https://archive.ubuntu.com/ubuntu/ https://security.ubuntu.com/ubuntu/ > "$mirrors"
fi
echo "$mirrors is now:"
cat "$mirrors"
# Remove third-party Microsoft apt sources from hosted Ubuntu runners: CI only
# installs from the Ubuntu archive, and packages.microsoft.com intermittently
# returns 403 Forbidden during apt-get update on newer runner images.
for src in /etc/apt/sources.list.d/*; do
  [ -f "$src" ] || continue
  if grep -q 'packages\.microsoft\.com' "$src" 2>/dev/null; then
    echo "removing unused third-party apt source: $src"
    rm -f "$src"
  fi
done
