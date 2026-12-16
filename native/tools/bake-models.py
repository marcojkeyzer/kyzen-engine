#!/usr/bin/env python3
"""Offline baker for the curated Kyzen tree / shrub / ground-plant variants.

Extracts a fixed 15-variant selection from the source packs in
``assets/3dmodels/``, normalizes every variant to unit height (base at
``y == 0``, XZ bbox centred on the origin), decimates each variant to its
triangle budget by vertex clustering (only within one ``(layer, kind)``
bucket), deduplicates + resizes the base-colour textures to 256x256 with a
9-level premultiplied-alpha mip chain, and writes:

    assets/models.kzb            packed binary blob (see header below)
    src/models.hpp               C++ constants + Variant table
    shaders/model-variants.glsl  GLSL capacity/offset tables
    src/model-assets.S           .incbin wrapper (exact size assertion)
    assets/3dmodels/NOTICE.md    provenance / licence record for all packs

Run from the repo root or from ``native/`` (paths resolved from this file):

    python3 native/tools/bake-models.py
    python3 tools/bake-models.py --inventory   # list sources, write nothing

Packed vertex (40 bytes, 10 x float32):
    pos[3], normal[3] (unit length), uv[2], layer, kind
    kind: 0.0 = opaque (bark), 1.0 = alpha-MASK foliage / cutout plant

Binary blob header (16 x uint32 LE, 64 bytes): magic0=0x4E5A594B ("KYZN"),
magic1=0x314C444D ("MDL1"), version, variantCount, textureLayers, texSize,
mipLevels, vertexCount, indexCount, vertexOffset, indexOffset,
textureOffset, totalBytes, reserved[3]. Sections are 16-byte aligned;
texture data is layer-major, mip-minor (349524 bytes per 256x256 layer,
matching makeMaterials() in src/main.cpp).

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

TEX_SIZE = 256
MIP_LEVELS = 9
LAYER_BYTES = sum((TEX_SIZE >> i) ** 2 * 4 for i in range(MIP_LEVELS))  # 349524
MAGIC0, MAGIC1, VERSION = 0x4E5A594B, 0x314C444D, 1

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


def _resample_axis(f, sw, sh, vertical):
    """Area-average resample of a premult float image along one axis to
    TEX_SIZE. Separable: horizontal pass then vertical pass."""
    dst = TEX_SIZE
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


def texture_layer_bytes(png_bytes, label):
    """PNG bytes -> 349524-byte layer: 256x256 base + 8 premult box mips."""
    w, h, rgba = decode_png(png_bytes)
    f = _premult(w, h, rgba)
    f = _resample_axis(f, w, h, vertical=False)
    f = _resample_axis(f, TEX_SIZE, h, vertical=True)
    blob = bytearray(_unpremult_store(f, TEX_SIZE, TEX_SIZE))
    cw, ch, cf = TEX_SIZE, TEX_SIZE, f
    for _level in range(1, MIP_LEVELS):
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
        blob += _unpremult_store(nf, nw, nh, boost_alpha=True)
        cw, ch, cf = nw, nh, nf
    if len(blob) != LAYER_BYTES:
        fail(f"internal: layer {label} is {len(blob)} bytes, want {LAYER_BYTES}")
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
# Vertex tuple: (x,y,z, nx,ny,nz, u,v, layer, kind); indices: list[int].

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
        out.append(((v[0] - cx) * s, (v[1] - mn[1]) * s, (v[2] - cz) * s,
                    n[0], n[1], n[2], v[6], v[7], v[8], v[9]))
    natural = {"height": height, "width": mx[0] - mn[0], "depth": mx[2] - mn[2],
               "min_y": mn[1]}
    return out, indices, natural


def _cluster_once(verts, indices, cell):
    # Bucket is (layer, kind) exactly as specified: vertices are only ever
    # merged within one bucket, so layer/kind can never bleed across.
    # Duplicate triangles created by clustering are dropped and unused
    # clusters are compacted away, so the triangle budget is spent on
    # distinct geometry (the source foliage is largely a triangle soup:
    # without de-duplication a coarse cell wastes the whole budget on
    # repeated copies of a handful of triangles).
    clusters = {}
    order = []
    remap = [0] * len(verts)
    for i, v in enumerate(verts):
        key = (v[8], v[9], math.floor(v[0] / cell), math.floor(v[1] / cell),
               math.floor(v[2] / cell))
        ci = clusters.get(key)
        if ci is None:
            ci = len(order)
            clusters[key] = ci
            order.append([0.0] * 10 + [0])  # sums + count
        acc = order[ci]
        for k in range(10):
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
                          round(acc[8] / cnt), round(acc[9] / cnt)))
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


def decimate(verts, indices, budget):
    """Vertex-clustering decimation to <= budget triangles (no-op if the
    variant already fits). Cell size is bisected in normalized space."""
    tris = len(indices) // 3
    if tris <= budget:
        return verts, indices, False
    lo, hi = 1e-4, 0.75
    best = None
    for _ in range(26):
        cell = math.sqrt(lo * hi)
        cv, ci = _cluster_once(verts, indices, cell)
        if len(ci) // 3 <= budget:
            best = (cv, ci)
            hi = cell
        else:
            lo = cell
    if best is None:
        fail(f"decimation could not reach budget {budget} (stuck at {tris} tris)")
    return best[0], best[1], True


class TextureRegistry:
    def __init__(self):
        self.layers = []        # list of (png_bytes, label)
        self._by_hash = {}

    def layer_for(self, png_bytes, label):
        h = hashlib.sha256(png_bytes).hexdigest()
        if h not in self._by_hash:
            self._by_hash[h] = len(self.layers)
            self.layers.append((png_bytes, label))
        return self._by_hash[h]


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
        img_idx, kind, mat_name = material_basecolor(js, prim["material"])
        png, img_name = image_bytes(js, data, bin_off, img_idx)
        layer = registry.layer_for(png, f"{img_name} ({mat_name})")
        if layer not in layers:
            layers.append(layer)
        base = len(verts)
        for p, n, t in zip(pos, nor, uv):
            wp = apply_point(world_m, p)
            wn = apply_dir(world_m, n)
            verts.append((wp[0], wp[1], wp[2], wn[0], wn[1], wn[2],
                          float(t[0]), float(t[1]), float(layer), kind))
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
    layer = registry.layer_for(png_bytes, label)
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
                # kind 1.0: scanned ground plants are alpha-cutout cards.
                verts.append((p[0], p[1], p[2], n[0], n[1], n[2],
                              float(t[0]), float(t[1]), float(layer), 1.0))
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
    vertex_off = align16(64)
    index_off = align16(vertex_off + vertex_count * 40)
    texture_off = align16(index_off + index_count * 4)
    total = texture_off + len(layer_blobs)
    if total > 8 * 1024 * 1024:
        print(f"bake-models: warning: blob is {total} bytes (> 8 MiB budget)")

    blob = bytearray()
    header = [MAGIC0, MAGIC1, VERSION, variant_count, len(registry.layers),
              TEX_SIZE, MIP_LEVELS, vertex_count, index_count,
              vertex_off, index_off, texture_off, total, 0, 0, 0]
    blob += struct.pack("<16I", *header)
    blob += b"\x00" * (vertex_off - len(blob))
    for v in all_verts:
        blob += struct.pack("<10f", *v)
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
        'inline constexpr uint32_t vertexStride = 40u;',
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
    for i, (_png, label) in enumerate(registry.layers):
        lines.append(f"- layer {i}: {label}")
    lines += [
        "",
        "## Notes",
        "",
        "- Verify each pack's licence before redistributing the engine or its",
        "  assets. The two packs with no embedded licence (Gravel Rally tree",
        "  pack, scanned plants, and both FBX packs) are recorded here exactly",
        "  as found; no licence was inferred.",
        f"- Current blob: {total} bytes, {len(registry.layers)} texture layers "
        f"({LAYER_BYTES} bytes each).",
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
        verts, indices, decimated = decimate(verts, indices, BUDGETS[category])
        # Clustering averages can pull extremes inward; re-normalize so
        # the baked variant spans exactly y in [0, 1] (natural dims above
        # still describe the source).
        verts, indices, _renorm = normalize_variant(verts, indices)
        metas.append({"label": f"V{vi} {species}", "source": src_name,
                      "category": category, "layers": layers,
                      "raw_tris": raw_tris, "raw_verts": raw_verts,
                      "tris": len(indices) // 3, "verts": len(verts),
                      "natural": natural, "decimated": decimated,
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
        verts, indices, decimated = decimate(verts, indices, BUDGETS["ground"])
        verts, indices, _renorm = normalize_variant(verts, indices)
        metas.append({"label": f"V{vi} {label}", "source": f"{obj_name} + {tex_name}",
                      "category": "ground", "layers": layers,
                      "raw_tris": raw_tris, "raw_verts": raw_verts,
                      "tris": len(indices) // 3, "verts": len(verts),
                      "natural": natural, "decimated": decimated,
                      "first_index": len(all_indices),
                      "index_count": len(indices)})
        all_verts += verts
        all_indices += [(len(all_verts) - len(verts)) + i for i in indices]

    # Fail loudly rather than bake a corrupt blob: every packed vertex
    # must have a unit normal, an integral in-range layer, kind 0/1, and
    # a finite position inside the unit-height box.
    n_layers = len(registry.layers)
    for vi, v in enumerate(all_verts):
        nlen = math.sqrt(v[3] * v[3] + v[4] * v[4] + v[5] * v[5])
        if not (abs(nlen - 1.0) < 1e-3 and float(v[8]).is_integer()
                and 0 <= v[8] < n_layers and v[9] in (0.0, 1.0)
                and all(math.isfinite(c) for c in v)
                and -1e-4 <= v[1] <= 1.0 + 1e-4):
            fail(f"internal: corrupt baked vertex {vi}: {v}")
    if any(not (0 <= i < len(all_verts)) for i in all_indices):
        fail("internal: baked index out of range")

    total_tris = sum(m["tris"] for m in metas)
    if total_tris > 35000:
        fail(f"internal: total triangles {total_tris} exceed 35000")

    layer_blobs = bytearray()
    for png, label in registry.layers:
        layer_blobs += texture_layer_bytes(png, label)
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
              f"layers={m['layers']}  {'decimated' if m['decimated'] else '-'}")
    print(f"texture layers: {len(registry.layers)} ({LAYER_BYTES} B/layer), "
          f"vertices={len(all_verts)}, indices={len(all_indices)}, "
          f"total triangles={total_tris}")
    print(f"wrote {OUT_BLOB.relative_to(ROOT)}: {total} bytes")
    print(f"wrote {OUT_HPP.relative_to(ROOT)}, {OUT_GLSL.relative_to(ROOT)}, "
          f"{OUT_S.relative_to(ROOT)}, {OUT_NOTICE.relative_to(ROOT)}")
    for n in notes:
        print(f"note: {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
