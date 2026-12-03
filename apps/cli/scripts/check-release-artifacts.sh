#!/usr/bin/env bash
# The CLI release artifacts in <dir> before they are published (release.yml runs it in
# publish-cli-release and, for a dry run, in stage-cli-dry-run): every archive /install.sh,
# /install.ps1 and `wsmp update` download is present, listed in sha256.sum, and matches it.
# /install.sh and /install.ps1 verify against sha256.sum and fail closed, so a release that lacks
# an archive or its entry is refused here, before a node can meet a half-published one.
#
# cargo-dist ends sha256.sum with a blank line, which `sha256sum --strict` refuses as improperly
# formatted, so blank lines are dropped first; the published file then passes a strict check.
#
#   bash apps/cli/scripts/check-release-artifacts.sh <dir>
set -euo pipefail

[ "$#" -eq 1 ] || { echo "usage: $0 <dir>" >&2; exit 2; }
cd "$1"

sed -i '/^[[:space:]]*$/d' sha256.sum
for archive in wsmp-x86_64-unknown-linux-gnu.tar.xz wsmp-aarch64-unknown-linux-gnu.tar.xz wsmp-x86_64-unknown-linux-musl.tar.xz wsmp-aarch64-unknown-linux-musl.tar.xz wsmp-aarch64-apple-darwin.tar.xz wsmp-x86_64-apple-darwin.tar.xz wsmp-x86_64-pc-windows-msvc.zip; do
  if [ ! -f "$archive" ]; then
    echo "::error::$archive is missing from the release artifacts."
    exit 1
  fi
  if ! awk -v f="$archive" '($2 == f || $2 == "*" f) && $1 ~ /^[0-9a-f]+$/ && length($1) == 64 { found = 1 } END { exit !found }' sha256.sum; then
    echo "::error::sha256.sum has no entry for $archive."
    exit 1
  fi
done
sha256sum --check --strict sha256.sum
