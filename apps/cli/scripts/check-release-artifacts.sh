#!/usr/bin/env bash
# Verify release files before the shared bundle can be attested or published.
#
# cargo-dist ends sha256.sum with a blank line, which `sha256sum --strict` refuses as improperly
# formatted, so blank lines are dropped first; the published file then passes a strict check.
#
#   bash apps/cli/scripts/check-release-artifacts.sh <dir> <tag>
set -euo pipefail

[ "$#" -eq 2 ] || { echo "usage: $0 <dir> <tag>" >&2; exit 2; }
cd "$1"
tag=$2
archives=(source.tar.gz wsmp-{x86_64,aarch64}-unknown-linux-{gnu,musl}.tar.xz
  wsmp-{x86_64,aarch64}-apple-darwin.tar.xz wsmp-x86_64-pc-windows-msvc.zip)

for file in "${archives[@]}" "${archives[@]/%/.sha256}" sha256.sum dist-manifest.json wsmp-installer.{sh,ps1} wsmp.rb; do
  [ -s "$file" ] || { echo "::error::$file is missing or empty."; exit 1; }
done

checksum() {
  awk -v f="$1" '($2 == f || $2 == "*" f) && $1 ~ /^[0-9a-f]+$/ && length($1) == 64 { sum = $1; found++ }
    END { if (found != 1) exit 1; print sum }' "$2"
}

sed -i '/^[[:space:]]*$/d' sha256.sum
for archive in "${archives[@]}"; do
  expected=$(checksum "$archive" sha256.sum) ||
    { echo "::error::sha256.sum needs one valid entry for $archive."; exit 1; }
  [ "$(checksum "$archive" "$archive.sha256")" = "$expected" ] ||
    { echo "::error::$archive.sha256 does not match sha256.sum."; exit 1; }
done
sha256sum --check --strict sha256.sum

grep -qxF "  version \"${tag#v}\"" wsmp.rb
test "$(grep -c '^ *url "' wsmp.rb)" -eq 4
for target in {x86_64,aarch64}-{apple-darwin,unknown-linux-gnu}; do
  archive="wsmp-$target.tar.xz"
  url="https://github.com/$GITHUB_REPOSITORY/releases/download/$tag/$archive"
  expected=$(checksum "$archive" sha256.sum)
  awk -v url="$url" -v hash="$expected" '
    $1 == "url" && $2 == "\"" url "\"" {
      if (getline != 1 || $1 != "sha256" || $2 != "\"" hash "\"") exit 1
      matches++
    }
    END { if (matches != 1) exit 1 }' wsmp.rb ||
    { echo "::error::wsmp.rb does not pin the checked archive $archive."; exit 1; }
done
