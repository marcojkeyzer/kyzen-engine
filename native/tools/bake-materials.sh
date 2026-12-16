#!/usr/bin/env bash
# Optional offline asset refresh. Normal builds use the checked-in mip chain.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p assets
fetch() {
    local name=$1 md5=$2
    local jpg="$tmp/$name.jpg"
    curl -fSL --retry 2 --max-time 60 \
        "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/$name/${name}_diff_1k.jpg" -o "$jpg"
    printf '%s  %s\n' "$md5" "$jpg" | md5sum -c -
    for n in 256 128 64 32 16 8 4 2 1; do
        magick "$jpg" -colorspace RGB -filter Lanczos -resize "${n}x${n}!" \
            -colorspace sRGB -alpha opaque -strip -depth 8 RGBA:- >> "$tmp/materials.rgba"
    done
}
fetch forest_floor d67f308e4b8be6a65989e8dc76ec40fe
fetch grass_path_2 48cebe95af233211c9469a9bfe2f42f2
fetch rock_boulder_dry da794cd9be3db91e3160cf081109f322
fetch bark_brown_02 6669cca520594bdca19f94084984ab72
twig=https://dl.polyhaven.org/file/ph-assets/Models/png/1k/fir_tree_01/fir_tree_01_twig
curl -fSL --retry 2 --max-time 60 "${twig}_diff_1k.png" -o "$tmp/needle-color.png"
curl -fSL --retry 2 --max-time 60 "${twig}_alpha_1k.png" -o "$tmp/needle-mask.png"
printf '%s  %s\n' 3791a2e595b63410ed0bd054633373de "$tmp/needle-color.png" \
    02ab808c8b2ff77ad9fdb2f92892db80 "$tmp/needle-mask.png" | md5sum -c -
for n in 256 128 64 32 16 8 4 2 1; do
    magick "$tmp/needle-color.png" "$tmp/needle-mask.png" -alpha off -compose CopyOpacity -composite \
        -colorspace RGB -filter Lanczos -resize "${n}x${n}!" -colorspace sRGB -strip -depth 8 RGBA:- >> "$tmp/materials.rgba"
done
[[ $(wc -c < "$tmp/materials.rgba") == 1747620 ]]
mv "$tmp/materials.rgba" assets/materials.rgba
