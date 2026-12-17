#!/usr/bin/env python3
"""Offline baker for the curated Kyzen tree / shrub / ground-plant variants.

v2: extracts a fixed 15-variant selection from the source packs in
``assets/3dmodels/``, normalizes every variant to unit height (base at
``y == 0``, XZ bbox centred on the origin), decimates each variant to its
triangle budget (bark by vertex clustering; foliage by island/card-
preserving decimation so UVs never smear across separate leaf cards),
preserves ``COLOR_0`` vertex colours, deduplicates + resizes textures
(grayscale foliage to 512x512/10 mips, bark and native-resolution
true-colour ground plants to 256x256/9 mips) with alpha colour dilation
applied before premultiplying/mipmapping, and writes:

    assets/models.kzb            packed binary blob (see header below)
    src/models.hpp               C++ constants + Variant table
    shaders/model-variants.glsl  GLSL capacity/offset tables
    src/model-assets.S           .incbin wrapper (exact size assertion)
    assets/3dmodels/NOTICE.md    provenance / licence record for all packs

Run from the repo root or from ``native/`` (paths resolved from this file):

    python3 native/tools/bake-models.py
    python3 tools/bake-models.py --inventory   # list sources, write nothing

Packed vertex (52 bytes, 13 x float32):
    pos[3], normal[3] (unit length), uv[2], layer, kind, color[3]
    (``COLOR_0`` where the source has one, else white). ``layer`` is the
    array-local index into the texture array selected by ``kind``/size
    (see below), NOT a global texture index.
    kind: 0.0 = opaque (bark), 1.0 = grayscale-tinted foliage (decoded
    PNG saturation below 0.10), 2.0 = true-colour foliage (saturation
    at/above 0.10; the scanned ground plants). Decoded-saturation
    classification replaces the old fragile ``layer > 12.5`` test.

Binary blob header (16 x uint32 LE, 64 bytes): magic0=0x4E5A594B ("KYZN"),
magic1=0x314C444D ("MDL1"), version=2, variantCount, textureLayers,
texSize (=512, the high/foliage size), mipLevels (=10), vertexCount,
indexCount, vertexOffset, indexOffset, textureOffset, totalBytes,
loTextureLayers (256-px array), hiTextureLayers (512-px array),
loTexSize. Immediately after the header sits the per-layer table
(16 bytes/layer: size, mipLevels, byteOffset within the texture
section, packed (kind << 16) | arrayIndex). Sections are 16-byte
aligned; texture data is layer-major (registry order), mip-minor.
A Vulkan 2D_ARRAY image requires ONE extent/mip count per image, so
the blob feeds two arrays in src/main.cpp: 256x256/9-layer (bark +
native-res true-colour ground plants, binding=1) and 512x512/10-layer
(grayscale foliage, binding=2). All-512 would be 22.3 MB of textures
alone and bust the 16 MiB blob budget; the chosen split is ~13.9 MB.

PNG decoding: Pillow if importable, else a pure-stdlib decoder
(zlib + unfilter; 1/2/4/8/16-bit grey/RGB/palette/grey+alpha/RGBA,
non-interlaced), else ImageMagick (magick/convert) as a last resort.
"""
import hashlib
import io
import json
import math
import re
import shutil
import struct
import subprocess
import sys
import zipfile
import zlib
from collections import deque
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent  # native/
SRC3D = ROOT / "assets" / "3dmodels"
OUT_BLOB = ROOT / "assets" / "models.kzb"
OUT_HPP = ROOT / "src" / "models.hpp"
OUT_GLSL = ROOT / "shaders" / "model-variants.glsl"
OUT_S = ROOT / "src" / "model-assets.S"
OUT_NOTICE = SRC3D / "NOTICE.md"

GRAVEL_ZIP = SRC3D / "gravel-rally-tree-pack-27-trees-3-seasons.zip"
GRAVEL_GLB_MEMBER = "source/gravel_rally_tree_pack.glb"
SCANNED_ZIP = SRC3D / "scanned-plants-and-grass-free-download.zip"
SCANNED_INNER_ZIP = "source/Plants final.zip"
SCANNED_OBJ_MEMBER = "Plants final.obj"
PLANTS_READY_GLB = SRC3D / "plants_ready.glb"

TEX_SIZE_LO, MIP_LEVELS_LO = 256, 9
TEX_SIZE_HI, MIP_LEVELS_HI = 512, 10
TEX_SIZE, MIP_LEVELS = TEX_SIZE_HI, MIP_LEVELS_HI  # header fields (high array)
MAX_BLOB_BYTES = 16 * 1024 * 1024
SATURATION_THRESHOLD = 0.10  # gravel foliage <=0.034, ground plants >=0.238


def layer_bytes(size, mips):
    return sum((size >> i) ** 2 * 4 for i in range(mips))


LAYER_BYTES_LO = layer_bytes(TEX_SIZE_LO, MIP_LEVELS_LO)  # 349524
LAYER_BYTES_HI = layer_bytes(TEX_SIZE_HI, MIP_LEVELS_HI)  # 1398100
MAGIC0, MAGIC1, VERSION = 0x4E5A594B, 0x314C444D, 2
VERTEX_STRIDE = 52

# Curated selection; order is the baked variant order V0..V14.
GLB_SELECTION = [
    ("Tall black pine", "conifer"), ("Pine", "conifer"),
    ("Cypress", "conifer"), ("Juniper", "conifer"),
    ("Oak", "broadleaf"), ("Birch", "broadleaf"),
    ("Beech", "broadleaf"), ("Poplar", "broadleaf"),
    ("Bush", "shrub"), ("Hazel", "shrub"),
    ("Sapling", "shrub"), ("Thicket", "shrub"),
]
# Ground plants: (variant label, exact OBJ object name, outer-zip texture).
# The scanned OBJ splits plants into many `o` objects (plus `*.001`
# duplicates elsewhere and large `*_grouped` bunches); one well-mapped
# single object per plant is picked so each variant is one plant.
GROUND_SELECTION = [
    ("dandelion", "dandelion", "textures/dandelion_alpha_(256).png"),
    ("Purple_Flower", "Purple_Flower_Grouped",
     "textures/Purple_Flower_alpha_(256).png"),
    ("5_leaf_ground_plant", "5_leaf_ground_plant",
     "textures/5_leaf_ground_plant_(256).png"),
]
BUDGETS = {"conifer": 2500, "broadleaf": 2500, "shrub": 1200, "ground": 800}
CAPACITIES = [160] * 8 + [120] * 4 + [96] * 3  # trees, shrubs, ground = 2048
SEASON_RE = re.compile(r"^(.*) \((spring|summer|autumn)\)$", re.IGNORECASE)


def fail(msg):
    raise SystemExit(f"bake-models: error: {msg}")


def align16(n):
    return (n + 15) & ~15


# ---------------------------------------------------------------------------
# PNG decoding: Pillow -> pure stdlib -> ImageMagick
# ---------------------------------------------------------------------------

def _png_pure(data):
    """Decode a non-interlaced PNG to (w, h, bytearray RGBA8)."""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    pos, idat, plte, trns = 8, bytearray(), None, None
    w = h = bitdepth = colortype = interlace = None
    while pos + 8 <= len(data):
        length, ctype = struct.unpack_from(">I4s", data, pos)
        chunk = data[pos + 8:pos + 8 + length]
        if ctype == b"IHDR":
            w, h, bitdepth, colortype, _cm, _fm, interlace = struct.unpack(
                ">IIBBBBB", chunk[:13])
        elif ctype == b"PLTE":
            plte = chunk
        elif ctype == b"tRNS":
            trns = chunk
        elif ctype == b"IDAT":
            idat += chunk
        elif ctype == b"IEND":
            break
        pos += 12 + length
    if w is None or interlace != 0:
        raise ValueError("interlaced/unsupported PNG (pure decoder)")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[colortype]
    raw = zlib.decompress(bytes(idat))
    bpp_bits = channels * bitdepth            # bits per pixel
    row_bytes = (w * bpp_bits + 7) // 8
    bpp = max(1, (bpp_bits + 7) // 8)         # bytes per pixel for filtering
    out = bytearray(h * row_bytes)
    prev = bytearray(row_bytes)
    p = 0
    for y in range(h):
        ftype = raw[p]; p += 1
        row = bytearray(raw[p:p + row_bytes]); p += row_bytes
        if ftype == 1:
            for i in range(bpp, row_bytes):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(row_bytes):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(row_bytes):
                a = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(row_bytes):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 0xFF
        elif ftype != 0:
            raise ValueError(f"bad PNG filter {ftype}")
        out[y * row_bytes:(y + 1) * row_bytes] = row
        prev = row
    rgba = bytearray(w * h * 4)

    def sample(x, y, ch):
        if bitdepth == 8:
            return out[y * row_bytes + x * channels + ch]
        if bitdepth == 16:
            return out[y * row_bytes + (x * channels + ch) * 2]
        bitpos = (x * channels + ch) * bitdepth
        byte = out[y * row_bytes + bitpos // 8]
        shift = 8 - bitdepth - (bitpos % 8)
        v = (byte >> shift) & ((1 << bitdepth) - 1)
        return v * 255 // ((1 << bitdepth) - 1)

    for y in range(h):
        for x in range(w):
            o = (y * w + x) * 4
            if colortype == 6:
                rgba[o:o + 4] = (sample(x, y, 0), sample(x, y, 1),
                                 sample(x, y, 2), sample(x, y, 3))
            elif colortype == 2:
                rgba[o:o + 3] = (sample(x, y, 0), sample(x, y, 1), sample(x, y, 2))
                rgba[o + 3] = 255
            elif colortype == 4:
                g, a = sample(x, y, 0), sample(x, y, 1)
                rgba[o:o + 4] = (g, g, g, a)
            elif colortype == 0:
                g = sample(x, y, 0)
                rgba[o:o + 4] = (g, g, g, 255)
            else:  # palette
                idx = sample(x, y, 0) if bitdepth == 8 else \
                    (out[y * row_bytes + x * bitdepth // 8] >>
                     (8 - bitdepth - (x * bitdepth % 8))) & ((1 << bitdepth) - 1)
                rgba[o:o + 3] = plte[idx * 3:idx * 3 + 3]
                rgba[o + 3] = trns[idx] if trns and idx < len(trns) else 255
    return w, h, rgba


def _png_magick(data):
    exe = shutil.which("magick") or shutil.which("convert")
    if not exe:
        raise ValueError("no PNG decoder available")
    r = subprocess.run([exe, "png:-", "-depth", "8", "rgba:-"],
                       input=data, capture_output=True)
    if r.returncode != 0:
        raise ValueError(f"ImageMagick failed: {r.stderr.decode(errors='replace')}")
    # dimensions from IHDR
    w, h = struct.unpack_from(">II", data, 16)
    if len(r.stdout) != w * h * 4:
        raise ValueError("ImageMagick size mismatch")
    return w, h, bytearray(r.stdout)


def decode_png(data):
    """Decode PNG bytes to (w, h, RGBA8 bytearray); Pillow preferred."""
    try:
        from PIL import Image
        with Image.open(io.BytesIO(data)) as im:
            im = im.convert("RGBA")
            return im.width, im.height, bytearray(im.tobytes())
    except ImportError:
        pass
    try:
        return _png_pure(data)
    except Exception:
        return _png_magick(data)


def png_size(data):
    return struct.unpack_from(">II", data, 16)[:2] if data[:8] == b"\x89PNG\r\n\x1a\n" else (0, 0)


# ---------------------------------------------------------------------------
# Texture resize + premultiplied mip chain
# ---------------------------------------------------------------------------

def _premult(w, h, rgba):
    """RGBA8 -> flat float list [r*a, g*a, b*a, a] with a in 0..255."""
    n = w * h * 4
    f = [0.0] * n
    for i in range(0, n, 4):
        a = rgba[i + 3]
        if a == 255:
            f[i], f[i + 1], f[i + 2], f[i + 3] = float(rgba[i]), float(rgba[i + 1]), float(rgba[i + 2]), 255.0
        elif a:
            f[i] = rgba[i] * a / 255.0
            f[i + 1] = rgba[i + 1] * a / 255.0
            f[i + 2] = rgba[i + 2] * a / 255.0
            f[i + 3] = float(a)
    return f


def _unpremult_store(f, w, h, boost_alpha=False):
    """Float premult -> RGBA8 bytes. RGB is un-premultiplied where a > 0
    (colour of transparent texels is dropped, never smeared in). For mip
    levels > 0 the stored alpha gets a coverage-preserving boost
    (a ** 0.65) so alpha-cutout foliage does not vanish at distance; the
    internal chain keeps the true averaged alpha so the boost cannot
    compound. Opaque textures (a == 255) are unaffected."""
    out = bytearray(w * h * 4)
    for i in range(0, w * h * 4, 4):
        a = f[i + 3]
        if a <= 0.0:
            continue
        out[i] = min(255, max(0, round(f[i] * 255.0 / a)))
        out[i + 1] = min(255, max(0, round(f[i + 1] * 255.0 / a)))
        out[i + 2] = min(255, max(0, round(f[i + 2] * 255.0 / a)))
        sa = a
        if boost_alpha and a < 255.0:
            sa = 255.0 * (a / 255.0) ** 0.65
        out[i + 3] = min(255, max(0, round(sa)))
    return bytes(out)


def _dilate_straight(f, w, h):
    """Alpha colour dilation in place on straight RGBA floats (0..255):
    BFS-bleed RGB from every texel with a > 0 into a == 0 neighbours
    (4-neighbourhood). Alpha is never changed. Returns the fill count.
    After this, linear filtering across a cutout edge blends leaf colour
    with leaf colour instead of with the black RGB stored under a == 0."""
    from collections import deque as _dq
    q, filled = _dq(), 0
    visited = bytearray(w * h)
    for p in range(w * h):
        if f[p * 4 + 3] > 0.0:
            visited[p] = 1
            q.append(p)
    if not q:
        return 0
    while q:
        p = q.popleft()
        x, y = p % w, p // w
        o = p * 4
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                np_ = ny * w + nx
                if not visited[np_]:
                    visited[np_] = 1
                    no = np_ * 4
                    f[no], f[no + 1], f[no + 2] = f[o], f[o + 1], f[o + 2]
                    filled += 1
                    q.append(np_)
    return filled


def _dilate_rgba_bytes(rgba, w, h):
    """Source-resolution dilation on decoded RGBA8 (before premultiply)."""
    f = [float(c) for c in rgba]
    _dilate_straight(f, w, h)
    return bytearray(min(255, max(0, round(c))) for c in f)


def _premult_to_straight(f, w, h):
    out = [0.0] * (w * h * 4)
    for i in range(0, w * h * 4, 4):
        a = f[i + 3]
        out[i + 3] = a
        if a > 0.0:
            out[i] = f[i] * 255.0 / a
            out[i + 1] = f[i + 1] * 255.0 / a
            out[i + 2] = f[i + 2] * 255.0 / a
    return out


def _store_straight(f, w, h, boost_alpha=False):
    """Straight float RGBA -> RGBA8 bytes, keeping dilated RGB even where
    a == 0 (those texels are transparent but must not read as black when
    the sampler linearly filters across a cutout edge). Mip alpha gets
    the coverage-preserving a**0.65 boost (see _unpremult_store)."""
    out = bytearray(w * h * 4)
    for i in range(0, w * h * 4, 4):
        out[i] = min(255, max(0, round(f[i])))
        out[i + 1] = min(255, max(0, round(f[i + 1])))
        out[i + 2] = min(255, max(0, round(f[i + 2])))
        a = f[i + 3]
        sa = 255.0 * (a / 255.0) ** 0.65 if (boost_alpha and 0.0 < a < 255.0) else a
        out[i + 3] = min(255, max(0, round(sa)))
    return bytes(out)


def _assert_dilated(straight, w, h, label, level, filled):
    # BFS over a connected grid must fill EVERY a==0 texel when any
    # a>0 texel exists (its copied RGB may legitimately be near-black
    # if the nearest opaque texel is, so fill count -- not colour --
    # is the checkable invariant).
    n_transparent = sum(1 for i in range(3, w * h * 4, 4) if straight[i] <= 0.0)
    if n_transparent and filled != n_transparent:
        fail(f"alpha dilation incomplete for {label} mip {level}: "
             f"filled {filled}/{n_transparent} transparent texels")


def _resample_axis(f, sw, sh, vertical, dst):
    """Area-average resample of a premult float image along one axis to
    ``dst``. Separable: horizontal pass then vertical pass."""
    if (vertical and sh == dst) or (not vertical and sw == dst):
        return f
    src_len = sh if vertical else sw
    other = sw if vertical else sh
    scale = src_len / dst
    out = [0.0] * (dst * other * 4)
    for d in range(dst):
        lo, hi = d * scale, (d + 1) * scale
        s0, s1 = int(math.floor(lo)), int(math.ceil(hi))
        weights = []
        for s in range(s0, min(s1, src_len)):
            wgt = min(hi, s + 1.0) - max(lo, float(s))
            if wgt > 0:
                weights.append((s, wgt))
        inv = 1.0 / max(hi - lo, 1e-9)
        for o in range(other):
            acc = [0.0, 0.0, 0.0, 0.0]
            for s, wgt in weights:
                idx = ((s * other + o) if vertical else (o * sw + s)) * 4
                for c in range(4):
                    acc[c] += f[idx + c] * wgt
            didx = ((d * other + o) if vertical else (o * dst + d)) * 4
            for c in range(4):
                out[didx + c] = acc[c] * inv
    return out


def texture_layer_bytes(png_bytes, label, size=TEX_SIZE_LO, mips=MIP_LEVELS_LO):
    """PNG bytes -> one layer of ``size``x``size`` + premult box mips
    (349524 B at 256/9, 1398100 B at 512/10). Alpha dilation runs on the
    decoded source before premultiplying, and again in straight space at
    every stored level so a == 0 texels keep dilated RGB in the blob."""
    w, h, rgba = decode_png(png_bytes)
    rgba = _dilate_rgba_bytes(rgba, w, h)
    f = _premult(w, h, rgba)
    f = _resample_axis(f, w, h, vertical=False, dst=size)
    f = _resample_axis(f, size, h, vertical=True, dst=size)
    straight = _premult_to_straight(f, size, size)
    filled = _dilate_straight(straight, size, size)
    _assert_dilated(straight, size, size, label, 0, filled)
    blob = bytearray(_store_straight(straight, size, size))
    cw, ch, cf = size, size, f
    for _level in range(1, mips):
        nw, nh = cw // 2, ch // 2
        nf = [0.0] * nw * nh * 4
        for y in range(nh):
            for x in range(nw):
                acc = [0.0, 0.0, 0.0, 0.0]
                for dy in (0, 1):
                    for dx in (0, 1):
                        idx = ((2 * y + dy) * cw + 2 * x + dx) * 4
                        for c in range(4):
                            acc[c] += cf[idx + c]
                o = (y * nw + x) * 4
                for c in range(4):
                    nf[o + c] = acc[c] * 0.25
        nstraight = _premult_to_straight(nf, nw, nh)
        nfilled = _dilate_straight(nstraight, nw, nh)
        _assert_dilated(nstraight, nw, nh, label, _level, nfilled)
        blob += _store_straight(nstraight, nw, nh, boost_alpha=True)
        cw, ch, cf = nw, nh, nf
    want = layer_bytes(size, mips)
    if len(blob) != want:
        fail(f"internal: layer {label} is {len(blob)} bytes, want {want}")
    return bytes(blob)


# ---------------------------------------------------------------------------
# Small vector / matrix helpers (glTF is column-major, Y-up)
# ---------------------------------------------------------------------------

def vnorm(v):
    n = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    if n < 1e-12:
        return (0.0, 1.0, 0.0)
    return (v[0] / n, v[1] / n, v[2] / n)


def mat_mul(a, b):
    """Column-major 4x4 product a*b."""
    r = [0.0] * 16
    for col in range(4):
        for row in range(4):
            r[col * 4 + row] = sum(a[k * 4 + row] * b[col * 4 + k] for k in range(4))
    return r


def node_local_matrix(node):
    if "matrix" in node:
        return [float(x) for x in node["matrix"]]
    t = node.get("translation", [0, 0, 0])
    r = node.get("rotation", [0, 0, 0, 1])  # x,y,z,w
    s = node.get("scale", [1, 1, 1])
    x, y, z, wq = [float(v) for v in r]
    rot = [
        1 - 2 * (y * y + z * z), 2 * (x * y + z * wq), 2 * (x * z - y * wq), 0,
        2 * (x * y - z * wq), 1 - 2 * (x * x + z * z), 2 * (y * z + x * wq), 0,
        2 * (x * z + y * wq), 2 * (y * z - x * wq), 1 - 2 * (x * x + y * y), 0,
        0, 0, 0, 1]
    m = rot[:]
    for col in range(3):
        for row in range(3):
            m[col * 4 + row] *= float(s[col])
    m[12], m[13], m[14] = [float(v) for v in t]
    return m


def apply_point(m, p):
    return (
        m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
        m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
        m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14])


def apply_dir(m, p):
    return vnorm((
        m[0] * p[0] + m[4] * p[1] + m[8] * p[2],
        m[1] * p[0] + m[5] * p[1] + m[9] * p[2],
        m[2] * p[0] + m[6] * p[1] + m[10] * p[2]))


# ---------------------------------------------------------------------------
# GLB reader
# ---------------------------------------------------------------------------

COMP_FMT = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}
COMP_SIZE = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
TYPE_N = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def parse_glb(data):
    if data[:4] != b"glTF":
        fail("not a GLB file")
    _ver, _len = struct.unpack_from("<II", data, 4)
    jlen, jtype = struct.unpack_from("<II", data, 12)
    if jtype != 0x4E4F534A:
        fail("GLB JSON chunk missing")
    js = json.loads(data[20:20 + jlen])
    bin_off = None
    p = 20 + jlen
    if p + 8 <= len(data):
        blen, btype = struct.unpack_from("<II", data, p)
        if btype == 0x004E4942:
            bin_off = p + 8
    if bin_off is None:
        fail("GLB binary chunk missing")
    return js, data, bin_off


def accessor_values(js, data, bin_off, acc_idx):
    acc = js["accessors"][acc_idx]
    if "sparse" in acc:
        fail("sparse accessors not supported")
    bv = js["bufferViews"][acc["bufferView"]]
    base = bin_off + bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    ctype, ncomp, count = acc["componentType"], TYPE_N[acc["type"]], acc["count"]
    fmt, csize = COMP_FMT[ctype], COMP_SIZE[ctype]
    elem = csize * ncomp
    stride = bv.get("byteStride", elem)
    normalized = acc.get("normalized", False)
    fmtstr = "<" + fmt * ncomp
    out = []
    for i in range(count):
        vals = struct.unpack_from(fmtstr, data, base + i * stride)
        if normalized and ctype != 5126:
            if ctype in (5120, 5122):
                mx = 127.0 if ctype == 5120 else 32767.0
                vals = tuple(max(v / mx, -1.0) for v in vals)
            else:
                mx = 255.0 if ctype == 5121 else (65535.0 if ctype == 5123 else 4294967295.0)
                vals = tuple(v / mx for v in vals)
        out.append(vals[0] if ncomp == 1 else tuple(float(v) for v in vals))
    return out


def image_bytes(js, data, bin_off, image_idx):
    im = js["images"][image_idx]
    if "bufferView" not in im:
        fail(f"external GLB image {im.get('name')} not supported")
    bv = js["bufferViews"][im["bufferView"]]
    off = bin_off + bv.get("byteOffset", 0)
    return data[off:off + bv["byteLength"]], im.get("name", f"image{image_idx}")


def material_basecolor(js, mat_idx):
    """(texture source image idx, kind) for a material; kind 1 iff MASK."""
    m = js["materials"][mat_idx]
    kind = 1.0 if m.get("alphaMode") == "MASK" else 0.0
    tex = m.get("pbrMetallicRoughness", {}).get("baseColorTexture")
    if tex is None:
        fail(f"material {m.get('name')} has no baseColorTexture")
    return js["textures"][tex["index"]]["source"], kind, m.get("name", "?")


def node_world_matrices(js):
    parent = {}
    for i, node in enumerate(js.get("nodes", [])):
        for c in node.get("children", []):
            parent[c] = i
    roots = []
    for scene in js.get("scenes", []):
        roots += scene.get("nodes", [])
    world = {}

    def walk(idx, parent_m):
        m = mat_mul(parent_m, node_local_matrix(js["nodes"][idx])) if parent_m else \
            node_local_matrix(js["nodes"][idx])
        world[idx] = m
        for c in js["nodes"][idx].get("children", []):
            walk(c, m)
    for r in roots:
        if r not in world:
            walk(r, None)
    # Nodes unreachable from a scene (should not happen): identity-parented.
    for i in range(len(js.get("nodes", []))):
        if i not in world:
            walk(i, None)
    return world


# ---------------------------------------------------------------------------
# Scanned-plants OBJ reader (nested zip)
# ---------------------------------------------------------------------------

def load_scanned():
    """Returns (objects, verts, uvs, norms, outer_textures dict name->bytes).
    objects: name -> {"material": str, "faces": [[(vi,ti,ni), ...], ...]}"""
    with zipfile.ZipFile(SCANNED_ZIP) as outer:
        outer_textures = {n: outer.read(n) for n in outer.namelist()
                          if n.lower().endswith(".png")}
        inner_bytes = outer.read(SCANNED_INNER_ZIP)
    with zipfile.ZipFile(io.BytesIO(inner_bytes)) as inner:
        obj_text = inner.read(SCANNED_OBJ_MEMBER).decode("utf-8", errors="replace")
    verts, uvs, norms, objects = [], [], [], {}
    cur = None
    for line in obj_text.splitlines():
        if line.startswith("v "):
            p = line.split()
            verts.append((float(p[1]), float(p[2]), float(p[3])))
        elif line.startswith("vt "):
            p = line.split()
            uvs.append((float(p[1]), float(p[2])))
        elif line.startswith("vn "):
            p = line.split()
            norms.append((float(p[1]), float(p[2]), float(p[3])))
        elif line.startswith("o "):
            cur = line[2:].strip()
            objects[cur] = {"material": None, "faces": []}
        elif line.startswith("usemtl ") and cur is not None:
            objects[cur]["material"] = line[7:].strip()
        elif line.startswith("f ") and cur is not None:
            face = []
            for tok in line.split()[1:]:
                seg = tok.split("/")
                vi = int(seg[0]) if seg[0] else 0
                ti = int(seg[1]) if len(seg) > 1 and seg[1] else 0
                ni = int(seg[2]) if len(seg) > 2 and seg[2] else 0
                face.append((vi, ti, ni))
            objects[cur]["faces"].append(face)
    return objects, verts, uvs, norms, outer_textures


def obj_tri_count(obj):
    return sum(max(0, len(f) - 2) for f in obj["faces"])


def obj_bbox(obj, verts):
    mn = [1e30] * 3; mx = [-1e30] * 3; seen = False
    for f in obj["faces"]:
        for vi, _ti, _ni in f:
            if 1 <= vi <= len(verts):
                seen = True
                p = verts[vi - 1]
                for k in range(3):
                    mn[k] = min(mn[k], p[k]); mx[k] = max(mx[k], p[k])
    return (tuple(mn), tuple(mx)) if seen else None


def fmt_bbox(bb):
    if bb is None:
        return "empty"
    mn, mx = bb
    return ("min(%s) max(%s) size(%s)" % (
        ",".join(f"{v:.3f}" for v in mn), ",".join(f"{v:.3f}" for v in mx),
        ",".join(f"{mx[k] - mn[k]:.3f}" for k in range(3))))


# ---------------------------------------------------------------------------
# Variant geometry: normalize, decimate, merge
# ---------------------------------------------------------------------------
# Vertex tuple (13 floats): (x,y,z, nx,ny,nz, u,v, layer, kind, r,g,b);
# indices: list[int]. layer is array-local (see TextureRegistry).

def normalize_variant(verts, indices):
    mn = [min(v[k] for v in verts) for k in range(3)]
    mx = [max(v[k] for v in verts) for k in range(3)]
    height = mx[1] - mn[1]
    if height <= 0:
        fail("variant has zero height")
    cx, cz = (mn[0] + mx[0]) / 2.0, (mn[2] + mx[2]) / 2.0
    s = 1.0 / height
    out = []
    for v in verts:
        n = vnorm(v[3:6])
        col = v[10:13] if len(v) > 10 else (1.0, 1.0, 1.0)
        out.append(((v[0] - cx) * s, (v[1] - mn[1]) * s, (v[2] - cz) * s,
                    n[0], n[1], n[2], v[6], v[7], v[8], v[9],
                    float(col[0]), float(col[1]), float(col[2])))
    natural = {"height": height, "width": mx[0] - mn[0], "depth": mx[2] - mn[2],
               "min_y": mn[1]}
    return out, indices, natural


def _cluster_once(verts, indices, cell, key_fn=None):
    # Bucket always starts with (layer, kind): vertices are only ever
    # merged within one bucket, so layer/kind can never bleed across.
    # Foliage fallback passes a key_fn adding islandId/uvCell/octant.
    # Duplicate triangles created by clustering are dropped and unused
    # clusters are compacted away, so the triangle budget is spent on
    # distinct geometry (the source foliage is largely a triangle soup:
    # without de-duplication a coarse cell wastes the whole budget on
    # repeated copies of a handful of triangles).
    clusters = {}
    order = []
    remap = [0] * len(verts)
    for i, v in enumerate(verts):
        if key_fn is not None:
            key = key_fn(cell, v)
        else:
            key = (v[8], v[9], math.floor(v[0] / cell), math.floor(v[1] / cell),
                   math.floor(v[2] / cell))
        ci = clusters.get(key)
        if ci is None:
            ci = len(order)
            clusters[key] = ci
            order.append([0.0] * 13 + [0])  # sums + count
        acc = order[ci]
        for k in range(13):
            acc[k] += v[k]
        acc[10] += 1
        remap[i] = ci
    out_verts = []
    for acc in order:
        cnt = acc[10]
        n = vnorm((acc[3] / cnt, acc[4] / cnt, acc[5] / cnt))
        # layer/kind are uniform within a cluster bucket, so averaging
        # (not summing!) reproduces them exactly.
        out_verts.append((acc[0] / cnt, acc[1] / cnt, acc[2] / cnt,
                          n[0], n[1], n[2], acc[6] / cnt, acc[7] / cnt,
                          round(acc[8] / cnt), round(acc[9] / cnt),
                          acc[10] / cnt, acc[11] / cnt, acc[12] / cnt))
    raw_idx, seen_tris = [], set()
    for t in range(0, len(indices), 3):
        a, b, c = remap[indices[t]], remap[indices[t + 1]], remap[indices[t + 2]]
        if a == b or b == c or a == c:
            continue  # degenerate after clustering
        if (a, b, c) in seen_tris:
            continue  # exact duplicate created by clustering
        seen_tris.add((a, b, c))
        raw_idx += (a, b, c)
    # Compact away clusters no surviving triangle references.
    compact, final_verts, out_idx = {}, [], []
    for ci in raw_idx:
        ni = compact.get(ci)
        if ni is None:
            ni = len(final_verts)
            compact[ci] = ni
            final_verts.append(out_verts[ci])
        out_idx.append(ni)
    return final_verts, out_idx


def _cluster_bisect(verts, indices, budget, key_fn=None, label='decimation'):
    tris = len(indices) // 3
    if tris <= budget:
        return verts, indices
    lo, hi = 1e-4, 0.75
    best = None
    for _ in range(26):
        cell = math.sqrt(lo * hi)
        cv, ci = _cluster_once(verts, indices, cell, key_fn)
        if len(ci) // 3 <= budget:
            best = (cv, ci)
            hi = cell
        else:
            lo = cell
    if best is None:
        fail(f"{label} could not reach budget {budget} (stuck at {tris} tris)")
    return best


def _tri_tuples(indices):
    return [(indices[i], indices[i + 1], indices[i + 2])
            for i in range(0, len(indices) - 2, 3)]


def _extract(verts, tris):
    """Compact the verts referenced by ``tris``; returns (verts, indices)."""
    remap, out_v, out_i = {}, [], []
    for t in tris:
        for vi in t:
            ni = remap.get(vi)
            if ni is None:
                ni = len(out_v)
                remap[vi] = ni
                out_v.append(verts[vi])
            out_i.append(ni)
    return out_v, out_i


def _vertex_signature(v):
    # Quantized pos+UV (+layer/kind): two corners are the same card corner
    # iff they agree on all of these, regardless of source vertex index.
    return (round(v[0] * 10000), round(v[1] * 10000), round(v[2] * 10000),
            round(v[6] * 10000), round(v[7] * 10000), round(v[8]), round(v[9]))


def _foliage_islands(verts, tris):
    """Connected components of triangles joined by shared quantized
    pos+UV edges. Each component is one leaf card / island; decimation
    must never merge geometry across components (that smeared UVs)."""
    parent = list(range(len(tris)))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    edge_owner = {}
    sigs = [_vertex_signature(v) for v in verts]
    for ti, (a, b, c) in enumerate(tris):
        for e in ((a, b), (b, c), (c, a)):
            key = tuple(sorted((sigs[e[0]], sigs[e[1]])))
            other = edge_owner.get(key)
            if other is None:
                edge_owner[key] = ti
            else:
                ra, rb = find(ti), find(other)
                if ra != rb:
                    parent[rb] = ra
    islands = {}
    for ti in range(len(tris)):
        islands.setdefault(find(ti), []).append(ti)
    return list(islands.values())


def _decimate_foliage(verts, indices, budget):
    """Island/card-preserving foliage decimation. Returns
    (verts, indices, mode, island_count)."""
    tris = _tri_tuples(indices)
    if len(tris) <= budget:
        return verts, indices, 'none', 0
    islands = _foliage_islands(verts, tris)
    largest = max(len(g) for g in islands)
    if largest <= budget and largest <= 0.5 * len(tris):
        # Subsample WHOLE islands, stratified by height: sort islands by
        # centroid y, then keep an island iff a systematic sample point
        # (one per budget slot along cumulative triangle count) lands in
        # it. Every kept/dropped unit is a whole card -- UVs untouched.
        def centroid_y(g):
            ys = [verts[tris[t][k]][1] for t in g for k in range(3)]
            xs = [verts[tris[t][k]][0] for t in g for k in range(3)]
            zs = [verts[tris[t][k]][2] for t in g for k in range(3)]
            n = max(1, len(ys))
            return (sum(ys) / n, sum(xs) / n, sum(zs) / n)
        ordered = sorted(islands, key=centroid_y)
        step = len(tris) / float(budget)
        targets = {(k + 0.5) * step for k in range(budget)}
        selected, chosen_tris, cum = set(), 0, 0.0
        for gi, g in enumerate(ordered):
            lo_c, hi_c = cum, cum + len(g)
            if any(lo_c <= t < hi_c for t in targets) and chosen_tris + len(g) <= budget:
                selected.add(gi)
                chosen_tris += len(g)
            cum = hi_c
        # Fill any leftover budget with whole unselected islands, same order.
        for gi, g in enumerate(ordered):
            if chosen_tris >= budget:
                break
            if gi not in selected and chosen_tris + len(g) <= budget:
                selected.add(gi)
                chosen_tris += len(g)
        kept = [tris[t] for gi in sorted(selected) for t in ordered[gi]]
        # Self-validation: kept set is a union of whole islands.
        kept_idx = {t for gi in selected for t in ordered[gi]}
        for g in islands:
            inside = [t in kept_idx for t in g]
            if any(inside) and not all(inside):
                fail('internal: island-preserved decimation split a leaf card')
        cv, ci = _extract(verts, kept)
        return cv, ci, 'island-subsample', len(islands)
    # One giant component dominates: cluster, but bucket vertices by
    # (layer, kind, islandId, uvCell, normalOctant, xyzCell) so merges
    # never cross island boundaries and UV smear stays within a uvCell.
    vert_island = {}
    for gi, g in enumerate(islands):
        for t in g:
            for vi in tris[t]:
                vert_island.setdefault(vi, gi)
    keys = []
    for vi, v in enumerate(verts):
        octant = (int(v[3] >= 0) << 2) | (int(v[4] >= 0) << 1) | int(v[5] >= 0)
        keys.append((float(v[8]), float(v[9]), vert_island.get(vi, -1), octant,
                     v[6], v[7]))

    _key_by_id = {id(v): keys[i] for i, v in enumerate(verts)}

    def cell_key(cell, v):
        # _cluster_once passes the vertex tuple; recover its precomputed
        # island/octant by identity (tuples are the same objects).
        k = _key_by_id[id(v)]
        return (k[0], k[1], k[2],
                math.floor(v[0] / cell), math.floor(v[1] / cell), math.floor(v[2] / cell),
                math.floor(k[4] / cell), math.floor(k[5] / cell), k[3])
    cv, ci = _cluster_bisect(verts, indices, budget, cell_key, 'foliage fallback clustering')
    return cv, ci, 'island-cluster-fallback', len(islands)


def decimate(verts, indices, budget):
    """Budget split ~35% bark (vertex clustering) / ~65% foliage
    (island-preserving), with unused budget rolling to the other group.
    Returns (verts, indices, decimated, info dict)."""
    tris = len(indices) // 3
    if tris <= budget:
        n_fol = sum(1 for t in _tri_tuples(indices) if any(verts[vi][9] > 0.5 for vi in t))
        return verts, indices, False, {'mode': 'none', 'bark_tris': tris - n_fol,
                                      'foliage_tris': n_fol, 'islands': 0,
                                      'bark_out': tris - n_fol, 'foliage_out': n_fol}
    bark_tris, fol_tris = [], []
    for t in _tri_tuples(indices):
        kinds = {verts[vi][9] for vi in t}
        (fol_tris if any(k > 0.5 for k in kinds) else bark_tris).append(t)
    bark_budget0 = int(round(0.35 * budget))
    fol_budget0 = budget - bark_budget0
    info = {'mode': '', 'bark_tris': len(bark_tris), 'foliage_tris': len(fol_tris), 'islands': 0}

    def run_bark(b):
        if not bark_tris:
            return [], []
        bv, bi = _extract(verts, bark_tris)
        return _cluster_bisect(bv, bi, b, None, 'bark clustering')

    def run_fol(b):
        if not fol_tris:
            return [], [], 'none', 0
        fv, fi = _extract(verts, fol_tris)
        return _decimate_foliage(fv, fi, b)

    fv, fi, mode, nislands = run_fol(fol_budget0)
    bv, bi = run_bark(bark_budget0)
    # Rollover: whichever group under-used its nominal cap frees budget
    # for the group that was capped.
    if len(bark_tris) > len(bi) // 3 and len(fol_tris) >= len(fi) // 3 and len(fi) // 3 < fol_budget0:
        bv, bi = run_bark(budget - len(fi) // 3)
    if len(fol_tris) > len(fi) // 3 and len(bark_tris) >= len(bi) // 3 and len(bi) // 3 < bark_budget0:
        fv, fi, mode, nislands = run_fol(budget - len(bi) // 3)
    info.update({'mode': mode, 'islands': nislands,
                 'bark_out': len(bi) // 3, 'foliage_out': len(fi) // 3})
    out_v = list(bv) + list(fv)
    out_i = list(bi) + [len(bv) + i for i in fi]
    if len(out_i) // 3 > budget:
        fail(f"decimation exceeded budget {budget}: {len(out_i)//3} tris")
    return out_v, out_i, True, info


def _png_stats(png_bytes):
    """(w, h, mean saturation over a>10 texels) for kind classification:
    saturation = mean((maxRGB-minRGB)/255). Gravel foliage scans are
    near-grayscale (<=0.034); scanned ground plants are true colour
    (>=0.238), so a 0.10 threshold separates them cleanly."""
    w, h, rgba = decode_png(png_bytes)
    tot, n = 0.0, 0
    for i in range(0, w * h * 4, 4):
        if rgba[i + 3] > 10:
            tot += (max(rgba[i], rgba[i + 1], rgba[i + 2])
                    - min(rgba[i], rgba[i + 1], rgba[i + 2])) / 255.0
            n += 1
    return w, h, (tot / n if n else 0.0)


class TextureRegistry:
    """Deduplicated texture layers. Each entry: dict with png, label,
    foliage (alpha-MASK source), kind (0 bark / 1 grayscale foliage /
    2 true-colour foliage), size/mips (512/10 for kind-1 foliage, else
    256/9 -- see module docstring for the 16 MiB arithmetic), and
    array_index = local index inside its size's Vulkan 2D_ARRAY image."""

    def __init__(self):
        self.layers = []        # list of dicts, registry (global) order
        self._by_hash = {}
        self._array_counts = {TEX_SIZE_LO: 0, TEX_SIZE_HI: 0}
        self._stats = {}

    def stats_for(self, png_bytes):
        h = hashlib.sha256(png_bytes).hexdigest()
        if h not in self._stats:
            self._stats[h] = _png_stats(png_bytes)
        return self._stats[h]

    def layer_for(self, png_bytes, label, foliage):
        h = hashlib.sha256(png_bytes).hexdigest()
        idx = self._by_hash.get(h)
        if idx is not None:
            if self.layers[idx]['foliage'] != bool(foliage):
                fail(f"texture {label!r} reused as both bark and foliage")
            return idx
        _w, _h, sat = self.stats_for(png_bytes)
        kind = 0 if not foliage else (2 if sat >= SATURATION_THRESHOLD else 1)
        size, mips = (TEX_SIZE_HI, MIP_LEVELS_HI) if kind == 1 else (TEX_SIZE_LO, MIP_LEVELS_LO)
        entry = {'png': png_bytes, 'label': label, 'foliage': bool(foliage),
                 'kind': kind, 'size': size, 'mips': mips, 'saturation': sat,
                 'array_index': self._array_counts[size]}
        self._array_counts[size] += 1
        self._by_hash[h] = len(self.layers)
        self.layers.append(entry)
        return len(self.layers) - 1

    @property
    def lo_count(self):
        return self._array_counts[TEX_SIZE_LO]

    @property
    def hi_count(self):
        return self._array_counts[TEX_SIZE_HI]


def build_glb_variant(js, data, bin_off, world, mesh_idx, registry, label):
    mesh = js["meshes"][mesh_idx]
    node_idx = [i for i, nd in enumerate(js.get("nodes", []))
                if nd.get("mesh") == mesh_idx]
    if len(node_idx) != 1:
        fail(f"{label}: expected exactly one node for mesh {mesh_idx}, "
             f"found {len(node_idx)}")
    # World rotation/scale only: node translations place every tree in one
    # big scene grid, and normalize_variant re-centres anyway. The gravel
    # pack uses translation-only nodes, so this is a no-op rotation there,
    # but it keeps the baker correct for rotated/scaled nodes.
    world_m = world[node_idx[0]]
    verts, indices = [], []
    layers = []
    for prim in mesh["primitives"]:
        attrs = prim["attributes"]
        if "POSITION" not in attrs:
            fail(f"{label}: primitive without POSITION")
        pos = accessor_values(js, data, bin_off, attrs["POSITION"])
        nor = accessor_values(js, data, bin_off, attrs["NORMAL"]) \
            if "NORMAL" in attrs else [(0.0, 1.0, 0.0)] * len(pos)
        uv = accessor_values(js, data, bin_off, attrs["TEXCOORD_0"]) \
            if "TEXCOORD_0" in attrs else [(0.0, 0.0)] * len(pos)
        img_idx, is_mask, mat_name = material_basecolor(js, prim["material"])
        png, img_name = image_bytes(js, data, bin_off, img_idx)
        layer = registry.layer_for(png, f"{img_name} ({mat_name})", is_mask)
        entry = registry.layers[layer]
        if layer not in layers:
            layers.append(layer)
        # Preserve COLOR_0 (the gravel pack carries per-vertex colour on
        # every primitive); default white where a source lacks it.
        if "COLOR_0" in attrs:
            col = accessor_values(js, data, bin_off, attrs["COLOR_0"])
            if len(col) != len(pos):
                fail(f"{label}: COLOR_0 count {len(col)} != POSITION {len(pos)}")
        else:
            col = [(1.0, 1.0, 1.0)] * len(pos)
        base = len(verts)
        for p, n, t, c in zip(pos, nor, uv, col):
            wp = apply_point(world_m, p)
            wn = apply_dir(world_m, n)
            cc = (float(c[0]), float(c[1]), float(c[2])) if len(c) >= 3 else (1.0, 1.0, 1.0)
            verts.append((wp[0], wp[1], wp[2], wn[0], wn[1], wn[2],
                          float(t[0]), float(t[1]), float(entry['array_index']),
                          float(entry['kind']), cc[0], cc[1], cc[2]))
        if "indices" in prim:
            raw = accessor_values(js, data, bin_off, prim["indices"])
            indices += [base + int(i) for i in raw]
        else:
            indices += list(range(base, base + len(pos)))
        if prim.get("mode", 4) != 4:
            fail(f"{label}: non-triangle primitive mode {prim.get('mode')}")
    return verts, indices, layers


def build_obj_variant(obj, verts_all, uvs_all, norms_all, png_bytes,
                      registry, label):
    layer = registry.layer_for(png_bytes, label, True)
    entry = registry.layers[layer]
    verts, indices = [], []
    vmap = {}
    # Fan-triangulate polygons (OBJ objects here contain tris/quads/ngons).
    tris = []
    for face in obj["faces"]:
        if len(face) < 3:
            continue
        for i in range(1, len(face) - 1):
            tris.append((face[0], face[i], face[i + 1]))
    for tri in tris:
        for vi, ti, ni in tri:
            if not (1 <= vi <= len(verts_all)):
                fail(f"{label}: vertex index {vi} out of range")
            if not (1 <= ti <= len(uvs_all)):
                fail(f"{label}: face corner (v{vi}) has no UV; "
                     "refusing to bake an unmapped ground plant")
            key = (vi, ti, ni)
            idx = vmap.get(key)
            if idx is None:
                p = verts_all[vi - 1]
                if 1 <= ni <= len(norms_all):
                    n = vnorm(norms_all[ni - 1])
                else:
                    n = (0.0, 1.0, 0.0)
                t = uvs_all[ti - 1]
                idx = len(verts)
                vmap[key] = idx
                # Scanned ground plants: alpha-cutout cards, true colour
                # (kind from decoded saturation in the registry), no
                # COLOR_0 in OBJ -> white vertex colour.
                verts.append((p[0], p[1], p[2], n[0], n[1], n[2],
                              float(t[0]), float(t[1]), float(entry['array_index']),
                              float(entry['kind']), 1.0, 1.0, 1.0))
            indices.append(idx)
    if not verts:
        fail(f"{label}: empty geometry")
    # OBJ files here are Y-up (Blender): heights are along +Y and the
    # objects sit offset from the origin; normalize_variant recentres.
    return verts, indices, [layer]


# ---------------------------------------------------------------------------
# Selection + inventories
# ---------------------------------------------------------------------------

def load_gravel():
    if not GRAVEL_ZIP.exists():
        fail(f"missing {GRAVEL_ZIP}")
    with zipfile.ZipFile(GRAVEL_ZIP) as z:
        data = z.read(GRAVEL_GLB_MEMBER)
        loose = [n for n in z.namelist() if n.lower().endswith(".png")]
    js, _d, bin_off = parse_glb(data)
    return js, data, bin_off, loose


def resolve_glb_mesh(js, species):
    """Exactly one '(summer)' mesh whose name is exactly `species`."""
    hits = []
    for i, mesh in enumerate(js.get("meshes", [])):
        name = mesh.get("name", "")
        m = SEASON_RE.match(name)
        if m and m.group(1) == species and m.group(2).lower() == "summer":
            hits.append(i)
    if len(hits) != 1:
        fail(f"species {species!r}: expected exactly 1 summer mesh, "
             f"found {len(hits)} ({[js['meshes'][i].get('name') for i in hits]})")
    return hits[0]


def inventory():
    js, data, bin_off, loose = load_gravel()
    world = node_world_matrices(js)
    print(f"== {GRAVEL_ZIP.name} :: {GRAVEL_GLB_MEMBER} ==")
    print(f"generator={js.get('asset', {}).get('generator')!r} "
          f"meshes={len(js.get('meshes', []))} materials={len(js.get('materials', []))} "
          f"images={len(js.get('images', []))}")
    node_of_mesh = {}
    for i, nd in enumerate(js.get("nodes", [])):
        if "mesh" in nd:
            node_of_mesh[nd["mesh"]] = i
    for i, mesh in enumerate(js.get("meshes", [])):
        tris, mats, mn, mx = 0, [], [1e30] * 3, [-1e30] * 3
        for prim in mesh["primitives"]:
            if "indices" in prim:
                tris += js["accessors"][prim["indices"]]["count"] // 3
            pa = js["accessors"][prim["attributes"]["POSITION"]]
            for k in range(3):
                mn[k] = min(mn[k], pa["min"][k]); mx[k] = max(mx[k], pa["max"][k])
            mi = prim.get("material")
            if mi is not None:
                m = js["materials"][mi]
                t = m.get("pbrMetallicRoughness", {}).get("baseColorTexture", {})
                img = js["images"][t["index"]]["name"] if "index" in t else "?"
                mats.append(f"{m.get('name')}[{img},{m.get('alphaMode', 'OPAQUE')}]")
        rot_note = ""
        ni = node_of_mesh.get(i)
        if ni is not None:
            nd = js["nodes"][ni]
            if "rotation" in nd or "scale" in nd or "matrix" in nd:
                rot_note = " NODE-TRANSFORM"
        print(f"  mesh {i:2d} {mesh.get('name')!r}: {tris} tris, "
              f"bbox {fmt_bbox((tuple(mn), tuple(mx)))}, mats={mats}{rot_note}")
    print(f"  loose textures in zip ({len(loose)}): {loose}")
    for label, sp in [(s, s) for s, _c in GLB_SELECTION]:
        print(f"  curated {label!r} -> mesh {resolve_glb_mesh(js, sp)} "
              f"({js['meshes'][resolve_glb_mesh(js, sp)].get('name')!r})")

    print(f"\n== {SCANNED_ZIP.name} :: {SCANNED_INNER_ZIP} :: {SCANNED_OBJ_MEMBER} ==")
    objects, verts, uvs, norms, outer_tex = load_scanned()
    print(f"  verts={len(verts)} uvs={len(uvs)} normals={len(norms)} "
          f"objects={len(objects)}")
    for name, obj in objects.items():
        corners = sum(len(f) for f in obj["faces"])
        uv_ok = sum(1 for f in obj["faces"] for _v, ti, _n in f if 1 <= ti <= len(uvs))
        print(f"  object {name!r}: material={obj['material']!r} "
              f"faces={len(obj['faces'])} tris={obj_tri_count(obj)} "
              f"uv {uv_ok}/{corners}, bbox {fmt_bbox(obj_bbox(obj, verts))}")
    print(f"  outer textures ({len(outer_tex)}):")
    for n in sorted(outer_tex):
        w, h = png_size(outer_tex[n])
        _w, _h, rgba = decode_png(outer_tex[n])
        alpha = rgba[3::4]
        opaque = sum(1 for a in alpha if a > 127) / max(1, len(alpha))
        print(f"    {n}: {len(outer_tex[n])} bytes, {w}x{h}, "
              f"alpha>127 coverage {opaque:.1%}")
    for label, obj_name, tex in GROUND_SELECTION:
        if obj_name not in objects:
            fail(f"ground plant {label}: OBJ object {obj_name!r} not found")
        if tex not in outer_tex:
            fail(f"ground plant {label}: texture {tex!r} not in outer zip")
        print(f"  curated {label!r} -> object {obj_name!r} "
              f"({obj_tri_count(objects[obj_name])} tris) + {tex}")

    if PLANTS_READY_GLB.exists():
        pj, _d, _b = parse_glb(PLANTS_READY_GLB.read_bytes())
        print(f"\n== {PLANTS_READY_GLB.name} (not baked in v1) ==")
        print(f"  asset extras: {pj.get('asset', {}).get('extras')}")
        for i, mesh in enumerate(pj.get("meshes", [])):
            tris = sum(pj["accessors"][p["indices"]]["count"] // 3
                       for p in mesh["primitives"] if "indices" in p)
            print(f"  mesh {i} {mesh.get('name')!r}: {tris} tris")
    for extra in sorted(SRC3D.glob("*.zip")):
        if extra in (GRAVEL_ZIP, SCANNED_ZIP):
            continue
        with zipfile.ZipFile(extra) as z:
            print(f"\n== {extra.name} (not baked in v1) == contents: {z.namelist()}")
    print("\ninventory only (--inventory): no files written")


# ---------------------------------------------------------------------------
# Output writers
# ---------------------------------------------------------------------------

def write_outputs(variants_meta, all_verts, all_indices, registry, layer_blobs):
    variant_count = len(variants_meta)
    if variant_count != 15 or len(CAPACITIES) != variant_count:
        fail(f"internal: {variant_count} variants, want 15")
    total_cap = sum(CAPACITIES)
    if total_cap != 2048:
        fail(f"internal: capacities sum to {total_cap}, want 2048")
    offsets, acc = [], 0
    for c in CAPACITIES:
        offsets.append(acc); acc += c
    # Smallest pad keeping the Tuft field 16-byte aligned in std430:
    # (80 + 20*VARIANTS + 4*PAD) % 16 == 0.
    pad = next(p for p in range(64)
               if (80 + 20 * variant_count + 4 * p) % 16 == 0)

    vertex_count, index_count = len(all_verts), len(all_indices)
    layer_table_bytes = 16 * len(registry.layers)
    vertex_off = align16(64 + layer_table_bytes)
    index_off = align16(vertex_off + vertex_count * VERTEX_STRIDE)
    texture_off = align16(index_off + index_count * 4)
    total = texture_off + len(layer_blobs)
    if total > MAX_BLOB_BYTES:
        fail(f"blob is {total} bytes (> 16 MiB budget); reduce texture sizes")
    # Per-layer table: size, mips, offset-in-texture-section, packed
    # (kind << 16) | array-local index.
    layer_offsets, acc = [], 0
    for e in registry.layers:
        layer_offsets.append(acc)
        acc += layer_bytes(e['size'], e['mips'])
    if acc != len(layer_blobs):
        fail(f"internal: layer table {acc} B != layer blobs {len(layer_blobs)} B")

    blob = bytearray()
    header = [MAGIC0, MAGIC1, VERSION, variant_count, len(registry.layers),
              TEX_SIZE, MIP_LEVELS, vertex_count, index_count,
              vertex_off, index_off, texture_off, total,
              registry.lo_count, registry.hi_count, TEX_SIZE_LO]
    blob += struct.pack("<16I", *header)
    for e, off in zip(registry.layers, layer_offsets):
        blob += struct.pack("<4I", e['size'], e['mips'], off,
                            (e['kind'] << 16) | e['array_index'])
    blob += b"\x00" * (vertex_off - len(blob))
    for v in all_verts:
        blob += struct.pack("<13f", *v)
    blob += b"\x00" * (index_off - len(blob))
    blob += struct.pack(f"<{index_count}I", *all_indices)
    blob += b"\x00" * (texture_off - len(blob))
    blob += layer_blobs
    assert len(blob) == total
    OUT_BLOB.write_bytes(bytes(blob))

    lines = [
        "#pragma once",
        "// Generated by tools/bake-models.py from assets/models.kzb: do not edit.",
        "// 15 unit-height variants (base y=0, XZ-centred); capacities sum to 2048.",
    ]
    for i, m in enumerate(variants_meta):
        lines.append(
            f"// V{i} {m['label']}: source={m['source']!r} natural "
            f"{m['natural']['width']:.3f}w x {m['natural']['depth']:.3f}d x "
            f"{m['natural']['height']:.3f}h m, textures={m['layers']}, "
            f"{m['raw_tris']}->{m['tris']} tris")
    lines += [
        '#include <array>',
        '#include <cstddef>',
        '#include <cstdint>',
        '',
        'namespace modelMesh {',
        f'inline constexpr uint32_t magic0 = 0x{MAGIC0:08X}u;',
        f'inline constexpr uint32_t magic1 = 0x{MAGIC1:08X}u;',
        f'inline constexpr uint32_t version = {VERSION}u;',
        f'inline constexpr uint32_t blobBytes = {total}u;',
        f'inline constexpr uint32_t variantCount = {variant_count}u;',
        f'inline constexpr uint32_t textureLayers = {len(registry.layers)}u;',
        f'inline constexpr uint32_t texSize = {TEX_SIZE}u;',
        f'inline constexpr uint32_t mipLevels = {MIP_LEVELS}u;',
        f'inline constexpr uint32_t loTexSize = {TEX_SIZE_LO}u;',
        f'inline constexpr uint32_t loMipLevels = {MIP_LEVELS_LO}u;',
        f'inline constexpr uint32_t loTextureLayers = {registry.lo_count}u;',
        f'inline constexpr uint32_t hiTexSize = {TEX_SIZE_HI}u;',
        f'inline constexpr uint32_t hiMipLevels = {MIP_LEVELS_HI}u;',
        f'inline constexpr uint32_t hiTextureLayers = {registry.hi_count}u;',
        f'inline constexpr uint32_t vertexStride = {VERTEX_STRIDE}u;',
        f'inline constexpr uint32_t vertexCount = {vertex_count}u;',
        f'inline constexpr uint32_t indexCount = {index_count}u;',
        f'inline constexpr uint32_t vertexOffset = {vertex_off}u;',
        f'inline constexpr uint32_t indexOffset = {index_off}u;',
        f'inline constexpr uint32_t textureOffset = {texture_off}u;',
        f'inline constexpr uint32_t totalCapacity = {total_cap}u;',
        'struct Variant { uint32_t firstIndex; uint32_t indexCount; '
        'uint32_t capacity; uint32_t baseInstance; };',
        f'inline constexpr std::array<Variant,{variant_count}> variants{{{{',
    ]
    rows = ",\n".join(
        f"    {{{m['first_index']}u,{m['index_count']}u,{cap}u,{off}u}}"
        for m, cap, off in zip(variants_meta, CAPACITIES, offsets))
    lines.append(rows + "}};")
    def _arr(name, vals):
        return (f"inline constexpr std::array<uint32_t,{len(vals)}> {name}{{{{" + ",".join(f"{x}u" for x in vals) + "}};")
    lines.append('// Per-layer table in registry order: offset is absolute in the blob.')
    lines.append(_arr('layerSizes', [e['size'] for e in registry.layers]))
    lines.append(_arr('layerMipLevels', [e['mips'] for e in registry.layers]))
    lines.append(_arr('layerOffsets', [texture_off + o for o in layer_offsets]))
    lines.append(_arr('layerArrayIndices', [e['array_index'] for e in registry.layers]))
    lines.append(_arr('layerKinds', [e['kind'] for e in registry.layers]))
    lines.append("}")
    OUT_HPP.write_text("\n".join(lines) + "\n")

    glsl = [
        "// Generated by tools/bake-models.py from assets/models.kzb: do not edit.",
        f"const uint MODEL_VARIANTS = {variant_count}u;",
        f"const uint MODEL_CAPACITY = {total_cap}u;",
        f"const uint MODEL_HDR_PAD = {pad}u;",
        "const uint MODEL_CAP[MODEL_VARIANTS] = uint[](" +
        ",".join(f"{c}u" for c in CAPACITIES) + ");",
        "const uint MODEL_OFFSET[MODEL_VARIANTS] = uint[](" +
        ",".join(f"{o}u" for o in offsets) + ");",
        "",
    ]
    OUT_GLSL.write_text("\n".join(glsl))

    OUT_S.write_text(
        ".section .rodata\n"
        ".balign 16\n"
        ".globl kyzen_model_blob\n"
        "kyzen_model_blob:\n"
        '.incbin "assets/models.kzb"\n'
        ".globl kyzen_model_blob_end\n"
        "kyzen_model_blob_end:\n"
        f".if (kyzen_model_blob_end - kyzen_model_blob) != {total}\n"
        '.error "Invalid Kyzen model asset size"\n'
        ".endif\n"
        '.section .note.GNU-stack,"",%progbits\n')
    return total


def write_notice(variants_meta, registry, total, baked_note):
    packs = []
    for p in sorted(SRC3D.iterdir()):
        if p.is_file() and p.name != "NOTICE.md":
            packs.append(p)
    lines = [
        "# Third-party model packs — provenance and licensing",
        "",
        "Generated by `tools/bake-models.py` (regenerated on every bake).",
        "Only the packs marked **baked** below contribute to",
        "`native/assets/models.kzb` (variants V0–V14 in `native/src/models.hpp`).",
        "The other packs are kept for a possible future bake and are not",
        "redistributed or linked by the engine build.",
        "",
        "| Pack file | Size | Provenance / licence found in the pack | Baked? |",
        "|---|---:|---|---|",
    ]
    info = {
        GRAVEL_ZIP.name: (
            "GLB `asset.generator` is \"Gravel Rally tree pack\"; no licence or "
            "copyright field is embedded in the GLB or zip. 81 meshes "
            "(27 species × Spring/Summer/Autumn), embedded PNG textures.",
            "**Yes — V0–V11** (Summer season, see below)"),
        SCANNED_ZIP.name: (
            "No licence/readme/.mtl in the zip. Nested `source/Plants final.zip` "
            "holds `Plants final.obj` (Blender 5.1.2 export, 29 `o` objects); "
            "loose 256px alpha PNGs sit in the outer zip's `textures/`.",
            "**Yes — V12–V14** (single objects, see below)"),
        PLANTS_READY_GLB.name: (
            "GLB `asset.extras`: author Salman Ramezani "
            "(https://sketchfab.com/Salman_3d_artist), licence **CC-BY-4.0** "
            "(http://creativecommons.org/licenses/by/4.0/), source "
            "https://sketchfab.com/3d-models/plants-ready-7cb66b15705447f9a3fb533a33e2d73f",
            "No (skipped in v1; ~238k tris, single material)"),
        "low-poly-big-old-tree-3d-model-free.zip": (
            "No licence/readme in the zip (`source/fsddfs1.fbx` + textures).",
            "No (FBX; skipped in v1)"),
        "tree-low-poly-lowpoly.zip": (
            "No licence/readme in the zip (`source/Tree 1 and 2.fbx` + `textures/Tree.png`).",
            "No (FBX; skipped in v1)"),
    }
    for p in packs:
        prov, baked = info.get(p.name, ("(no metadata recorded)", "No"))
        lines.append(f"| `{p.name}` | {p.stat().st_size} B | {prov} | {baked} |")
    lines += [
        "",
        "## Baked selection (current `models.kzb`, regenerated by the baker)",
        "",
        baked_note,
        "",
        "Per-variant raw/decimated triangle counts, natural dimensions and",
        "texture layers are listed in the header comments of `native/src/models.hpp`.",
        "",
        "Texture layers in the blob (deduplicated by content hash, in order):",
        "",
    ]
    for i, e in enumerate(registry.layers):
        lines.append(f"- layer {i}: {e['label']} "
                     f"({e['size']}x{e['size']}, {e['mips']} mips, kind={e['kind']}, "
                     f"array_index={e['array_index']}, saturation={e['saturation']:.3f})")
    lines += [
        "",
        "## Notes",
        "",
        "- Verify each pack's licence before redistributing the engine or its",
        "  assets. The two packs with no embedded licence (Gravel Rally tree",
        "  pack, scanned plants, and both FBX packs) are recorded here exactly",
        "  as found; no licence was inferred.",
        f"- Current blob: {total} bytes, {len(registry.layers)} texture layers "
        f"({registry.lo_count} x {LAYER_BYTES_LO} B at {TEX_SIZE_LO}px, "
        f"{registry.hi_count} x {LAYER_BYTES_HI} B at {TEX_SIZE_HI}px).",
        "",
    ]
    OUT_NOTICE.write_text("\n".join(lines))


def main(argv):
    if "--inventory" in argv:
        inventory()
        return 0
    unknown = [a for a in argv if a != "--inventory"]
    if unknown:
        fail(f"unknown arguments: {unknown} (only --inventory is supported)")
    for p in (GRAVEL_ZIP, SCANNED_ZIP):
        if not p.exists():
            fail(f"missing source pack {p}")

    registry = TextureRegistry()
    metas, all_verts, all_indices, notes = [], [], [], []

    js, data, bin_off, _loose = load_gravel()
    world = node_world_matrices(js)
    rotated = []
    for idx, nd in enumerate(js.get("nodes", [])):
        if "rotation" in nd or "scale" in nd or "matrix" in nd:
            rotated.append(js["meshes"][nd["mesh"]].get("name") if "mesh" in nd
                           else nd.get("name", f"node{idx}"))
    if rotated:
        notes.append(f"GLB nodes with rotation/scale/matrix (applied): {rotated}")
    else:
        notes.append("gravel pack nodes are translation-only; mesh vertices "
                     "are already Y-up in metres with bases at y≈0, so no "
                     "rotation/scale correction was needed (world matrices "
                     "are still applied, then variants are re-centred).")

    for vi, (species, category) in enumerate(GLB_SELECTION):
        mesh_idx = resolve_glb_mesh(js, species)
        src_name = js["meshes"][mesh_idx].get("name", species)
        verts, indices, layers = build_glb_variant(
            js, data, bin_off, world, mesh_idx, registry, src_name)
        raw_tris, raw_verts = len(indices) // 3, len(verts)
        verts, indices, natural = normalize_variant(verts, indices)
        verts, indices, decimated, dec_info = decimate(verts, indices, BUDGETS[category])
        # Clustering averages can pull extremes inward; re-normalize so
        # the baked variant spans exactly y in [0, 1] (natural dims above
        # still describe the source).
        verts, indices, _renorm = normalize_variant(verts, indices)
        metas.append({"label": f"V{vi} {species}", "source": src_name,
                      "category": category, "layers": layers,
                      "raw_tris": raw_tris, "raw_verts": raw_verts,
                      "tris": len(indices) // 3, "verts": len(verts),
                      "natural": natural, "decimated": decimated, "dec_info": dec_info,
                      "first_index": len(all_indices)})
        all_verts += verts
        all_indices += [len(all_verts) - len(verts) + i for i in indices]
        metas[-1]["index_count"] = len(indices)

    objects, overts, ouvts, onorms, outer_tex = load_scanned()
    for gi, (label, obj_name, tex_name) in enumerate(GROUND_SELECTION):
        vi = 12 + gi
        if obj_name not in objects:
            fail(f"ground plant {label}: OBJ object {obj_name!r} not found; "
                 f"available: {sorted(objects)}")
        if tex_name not in outer_tex:
            fail(f"ground plant {label}: texture {tex_name!r} missing from "
                 f"{SCANNED_ZIP.name}; available: {sorted(outer_tex)}")
        obj = objects[obj_name]
        uv_corners = sum(len(f) for f in obj["faces"])
        uv_ok = sum(1 for f in obj["faces"] for _v, ti, _n in f
                    if 1 <= ti <= len(ouvts))
        if uv_corners == 0 or uv_ok < uv_corners:
            fail(f"ground plant {label}: object {obj_name!r} has incomplete "
                 f"UVs ({uv_ok}/{uv_corners} corners mapped); refusing to bake")
        verts, indices, layers = build_obj_variant(
            obj, overts, ouvts, onorms, outer_tex[tex_name], registry,
            f"{label} ({tex_name})")
        raw_tris, raw_verts = len(indices) // 3, len(verts)
        verts, indices, natural = normalize_variant(verts, indices)
        verts, indices, decimated, dec_info = decimate(verts, indices, BUDGETS["ground"])
        verts, indices, _renorm = normalize_variant(verts, indices)
        metas.append({"label": f"V{vi} {label}", "source": f"{obj_name} + {tex_name}",
                      "category": "ground", "layers": layers,
                      "raw_tris": raw_tris, "raw_verts": raw_verts,
                      "tris": len(indices) // 3, "verts": len(verts),
                      "natural": natural, "decimated": decimated, "dec_info": dec_info,
                      "first_index": len(all_indices),
                      "index_count": len(indices)})
        all_verts += verts
        all_indices += [(len(all_verts) - len(verts)) + i for i in indices]

    # Fail loudly rather than bake a corrupt blob: every packed vertex
    # must have a unit normal, an integral array-local layer in range
    # for its kind's array, kind in {0,1,2}, finite pos/normal/uv/colour
    # inside the unit-height box.
    for vi, v in enumerate(all_verts):
        nlen = math.sqrt(v[3] * v[3] + v[4] * v[4] + v[5] * v[5])
        layer_ok = float(v[8]).is_integer() and 0 <= v[8] < (
            registry.hi_count if v[9] == 1.0 else registry.lo_count)
        if not (abs(nlen - 1.0) < 1e-3 and layer_ok
                and v[9] in (0.0, 1.0, 2.0)
                and all(math.isfinite(c) for c in v)
                and -1e-4 <= v[1] <= 1.0 + 1e-4):
            fail(f"internal: corrupt baked vertex {vi}: {v}")
    if any(not (0 <= i < len(all_verts)) for i in all_indices):
        fail("internal: baked index out of range")

    total_tris = sum(m["tris"] for m in metas)
    if total_tris > 35000:
        fail(f"internal: total triangles {total_tris} exceed 35000")

    layer_blobs = bytearray()
    for e in registry.layers:
        layer_blobs += texture_layer_bytes(e['png'], e['label'], e['size'], e['mips'])
    total = write_outputs(metas, all_verts, all_indices, registry, bytes(layer_blobs))

    baked_note = "\n".join(
        [f"- V{i} `{m['label']}` ← {m['source']} "
         f"({m['raw_tris']}→{m['tris']} tris, natural "
         f"{m['natural']['height']:.3f} m tall, layers {m['layers']})"
         for i, m in enumerate(metas)])
    write_notice(metas, registry, total, baked_note)

    for i, m in enumerate(metas):
        print(f"V{i:2d} {m['label']:<28} {m['source']:<46} "
              f"tris {m['raw_tris']:6d} -> {m['tris']:5d}  "
              f"verts {m['raw_verts']:6d} -> {m['verts']:5d}  "
              f"natural {m['natural']['width']:.2f}w x "
              f"{m['natural']['depth']:.2f}d x {m['natural']['height']:.2f}h m  "
              f"layers={m['layers']}  mode={m['dec_info']['mode']} "
              f"bark={m['dec_info'].get('bark_out', m['dec_info']['bark_tris'])} "
              f"foliage={m['dec_info'].get('foliage_out', m['dec_info']['foliage_tris'])} "
              f"islands={m['dec_info']['islands']}  "
              f"{'decimated' if m['decimated'] else '-'}")
    print(f"texture layers: {len(registry.layers)} "
          f"({registry.lo_count} x {TEX_SIZE_LO}px/{MIP_LEVELS_LO} mips "
          f"({LAYER_BYTES_LO} B) + {registry.hi_count} x "
          f"{TEX_SIZE_HI}px/{MIP_LEVELS_HI} mips ({LAYER_BYTES_HI} B)), "
          f"blob={total} bytes (<= {MAX_BLOB_BYTES}), "
          f"vertices={len(all_verts)}, indices={len(all_indices)}, "
          f"total triangles={total_tris}")
    for i, e in enumerate(registry.layers):
        print(f"  layer {i:2d} {e['label']:<40} kind={e['kind']} "
              f"{e['size']}px/{e['mips']}mips array={e['array_index']} sat={e['saturation']:.3f}")
    print(f"wrote {OUT_BLOB.relative_to(ROOT)}: {total} bytes")
    print(f"wrote {OUT_HPP.relative_to(ROOT)}, {OUT_GLSL.relative_to(ROOT)}, "
          f"{OUT_S.relative_to(ROOT)}, {OUT_NOTICE.relative_to(ROOT)}")
    for n in notes:
        print(f"note: {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
