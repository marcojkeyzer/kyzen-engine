#!/usr/bin/env bash
# Refresh the optional broadleaf branch photo layer. Ordinary builds are offline.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
url=https://dl.polyhaven.org/file/ph-assets/Models/png/1k/tree_small_02/tree_small_02_leaves
curl -fSL --max-time 60 "${url}_diff_1k.png" -o "$tmp/leaves.png"
curl -fSL --max-time 60 "${url}_alpha_1k.png" -o "$tmp/mask.png"
printf '%s  %s\n' 2c667193084725e8553062ddbdc73c7d "$tmp/leaves.png" \
    63199ba87a9e8928424bd8c3b8017bd0 "$tmp/mask.png" | md5sum -c -
for n in 256 128 64 32 16 8 4 2 1; do
    magick "$tmp/leaves.png" "$tmp/mask.png" -alpha off -compose CopyOpacity -composite \
        -colorspace RGB -filter Lanczos -resize "${n}x${n}!" -colorspace sRGB -strip -depth 8 RGBA:- >> "$tmp/leaves.rgba"
done
[[ $(wc -c < "$tmp/leaves.rgba") == 349524 ]]
mv "$tmp/leaves.rgba" assets/broadleaf.rgba
