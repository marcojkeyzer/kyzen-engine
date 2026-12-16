#!/bin/sh
set -eu
out=$1
mkdir -p "$(dirname "$out")"
tmp=$(mktemp -d "$(dirname "$out")/.headers.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
curl --fail --location --silent --show-error --retry 2 --connect-timeout 10 \
    "https://codeload.github.com/$2/tar.gz/refs/tags/$3" -o "$tmp/archive.tar.gz"
mkdir "$tmp/src"
tar -xzf "$tmp/archive.tar.gz" --strip-components=1 -C "$tmp/src"
touch "$tmp/src/.ready"
mv "$tmp/src" "$out"
