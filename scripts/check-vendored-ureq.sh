#!/bin/sh
# Shows that src-tauri/vendor/ureq is ureq 2.12.1 as published plus
# patches/ureq@2.12.1.patch, and nothing else. Downloads the published crate,
# or takes the path of a copy already here:
#
#   scripts/check-vendored-ureq.sh [ureq-2.12.1.crate]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
sum=02d1a66277ed75f640d608235660df48c8e3c19f3b4edb6a263315626cc3c01d
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ $# -gt 0 ]; then
  cp "$1" "$work/ureq.crate"
else
  curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --max-time 120 -o "$work/ureq.crate" \
    https://static.crates.io/crates/ureq/ureq-2.12.1.crate
fi
echo "$sum  $work/ureq.crate" | shasum -a 256 --check
tar -xzf "$work/ureq.crate" -C "$work"
published=$work/ureq-2.12.1
patch -s -d "$published" -p1 < "$root/patches/ureq@2.12.1.patch"
# Left out of the copy: what the library is not built from. Its https test
# holds a private key, and its workflow file is not ours to run.
(cd "$published" && rm -rf .github .gitignore examples tests CONTRIBUTING.md FUTURE.md README.tpl RELEASE.txt Cargo.lock Cargo.toml.orig)
diff -r "$published" "$root/src-tauri/vendor/ureq"
echo "src-tauri/vendor/ureq is ureq 2.12.1 plus its patch"
