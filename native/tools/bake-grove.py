#!/usr/bin/env python3
"""Bake orthographic normal/depth/coverage impostors for eight azimuths and two elevations.

A tile represents a small group of overlapping crowns, not one flattened tree.
The regular scene is conifer-dominant, with irregular spire ages and a few
broadleaf pockets, so distant cards read as separate trees rather than one
monochrome blob. The shells are built from the native tree.vert ring
proportions: three crown pieces, four rings per piece, and the pine/oak radius
profiles and ring heights. Branch-scale tufts roughen the silhouette without
turning it into noise. Each mip is averaged in linear premultiplied space, then
RGB is encoded to sRGB for the existing native texture array. Builds use the
checked-in output.

The same tile format is baked twice: the regular 40 m lattice uses the checked
in `grove-impostors.rgba`, while the wider 100 m outer lattice uses
`grove-outer.rgba`. The outer scene deliberately contains more, smaller crowns
so a wider card still reads as individual trees instead of one enlarged blob.
"""
import math
from pathlib import Path

TILE = 64
EXTENT = .92
SS = 4                       # 4x4 supersamples per stored texel
GROUND = -.29                # baked tree base below the card pivot; see forest.comp
SIDES = 8
PINE_R = (.42,.84,.38,.045)  # tree.vert pineRadius
OAK_R = (.15,.86,1.0,.06)    # tree.vert oakRadius

# species, x, z, height, seed. Heights are shell units of the grove scale.
# The small per-species scale below spans roughly the individual-tree range.
# About two thirds conifer: tall narrow spires at mixed ages, with broadleaf
# groups retained as coherent pockets rather than an even species checkerboard.
TREES = (
    ('needle', -.22,-.16,.84, 3),
    ('needle',  .26, .11,.78, 11),
    ('needle', -.19, .27,.72, 19),
    ('needle',  .29,-.28,.69, 29),
    ('needle',  .03,-.03,.81,211),
    ('needle', -.33,-.02,.65,223),
    ('broad',   .27,-.31,.68, 37),
    ('broad',  -.31, .25,.64, 41),
    # Mid canopy pockets: conifer ages step down around small broadleaf groups.
    ('needle',  .34, .30,.62, 53),
    ('needle', -.35, .34,.57, 67),
    ('needle',  .37,-.37,.59, 73),
    ('needle', -.37,-.39,.55, 89),
    ('broad',   .08, .34,.60, 97),
    ('broad',  -.08,-.32,.57,101),
    ('needle',  .14, .42,.53,103),
    ('needle', -.14, .43,.50,107),
    ('broad',   .41, .09,.52,109),
    ('needle', -.42, .15,.56,113),
    ('needle',  .42,-.14,.54,127),
    ('broad',  -.42,-.16,.50,131),
    # Edge/understory crowns stay individually distinct and mixed.
    ('needle',  .43, .35,.47,137),
    ('broad',  -.43, .39,.46,139),
    ('needle', -.42,-.42,.45,149),
    ('broad',   .42, .41,.44,151),
    ('needle',  .30, .43,.49,157),
    ('broad',  -.29, .43,.42,163),
    ('needle',  .43,-.30,.48,167),
    ('broad',  -.43,-.29,.44,173),
    ('needle',  .19,-.43,.52,179),
    ('needle', -.11,-.02,.70,227),
)


def hash01(i, salt=0):
    """Deterministic 24-bit hash in [0,1), independent of Python hash seeds."""
    h = (int(i)*0x9e3779b1 + int(salt)*0x85ebca77) & 0xffffffff
    h ^= h >> 16; h = (h*0x7feb352d) & 0xffffffff
    h ^= h >> 15; h = (h*0x846ca68b) & 0xffffffff
    h ^= h >> 16
    return (h >> 8)/16777216.0


def add_vertex(V, N, x, y, z, nx, ny, nz):
    V.append((x, y, z)); N.append((nx, ny, nz))
    return len(V)-1


def add_triangle(I, a, b, c):
    I.append((a, b, c))


def add_tube(V, N, I, x, z, y0, y1, r0, r1, lean, angle):
    """Tapered trunk tube with end caps (tree.vert stem piece 3)."""
    ca, sa = math.cos(angle), math.sin(angle)
    rings = []
    for t, r, y in ((0., r0, y0), (1., r1, y1)):
        lx, lz = ca*lean*t, sa*lean*t
        ring = []
        for s in range(SIDES):
            a = s*2*math.pi/SIDES
            dx, dz = math.cos(a), math.sin(a)
            ring.append(add_vertex(V, N, x+lx+dx*r, y, z+lz+dz*r, dx, 0, dz))
        rings.append(ring)
    for s in range(SIDES):
        sn = (s+1) % SIDES
        add_triangle(I, rings[0][s], rings[1][s], rings[0][sn])
        add_triangle(I, rings[0][sn], rings[1][s], rings[1][sn])
    b = add_vertex(V, N, x, y0, z, 0, -1, 0)
    t = add_vertex(V, N, x+ca*lean, y1, z+sa*lean, 0, 1, 0)
    for s in range(SIDES):
        sn = (s+1) % SIDES
        add_triangle(I, b, rings[0][sn], rings[0][s])
        add_triangle(I, t, rings[1][s], rings[1][sn])


def add_tuft(V, N, I, x, y, z, dx, dy, dz, length, width, hashv):
    """Low-poly foliage/branch tuft: a pointed spindle with outward normals."""
    ln = math.sqrt(dx*dx+dy*dy+dz*dz)
    dx, dy, dz = dx/ln, dy/ln, dz/ln
    ux, uy, uz = (0., 1., 0.) if abs(dy) < .85 else (1., 0., 0.)
    bx, by, bz = dy*uz-dz*uy, dz*ux-dx*uz, dx*uy-dy*ux
    bl = math.sqrt(bx*bx+by*by+bz*bz)
    bx, by, bz = bx/bl, by/bl, bz/bl
    cx, cy, cz = dy*bz-dz*by, dz*bx-dx*bz, dx*by-dy*bx
    h = length*.5
    w = width*(.9+.2*hashv)
    tip = add_vertex(V, N, x+dx*h, y+dy*h, z+dz*h, dx, dy, dz)
    tail = add_vertex(V, N, x-dx*.35*h, y-dy*.35*h, z-dz*.35*h, -dx, -dy, -dz)
    ring = []
    for k in range(4):
        a = k*math.pi/2 + hashv*1.57
        ca, sa = math.cos(a), math.sin(a)
        ox, oy, oz = bx*ca+cx*sa, by*ca+cy*sa, bz*ca+cz*sa
        px, py, pz = x+ox*w, y+oy*w, z+oz*w
        nl = math.sqrt(ox*ox+oy*oy+oz*oz)
        ring.append(add_vertex(V, N, px, py, pz, ox/nl, oy/nl, oz/nl))
    for k in range(4):
        kn = (k+1) % 4
        add_triangle(I, tip, ring[k], ring[kn])
        add_triangle(I, tail, ring[kn], ring[k])


def add_tree(V, N, I, species, cx, cz, H, seed, ground=GROUND):
    """One tree using tree.vert's three 4x8 shell pieces and stem proportions."""
    random = hash01(seed, 17)
    angle0 = hash01(seed, 101)*6.2831853
    ca0, sa0 = math.cos(angle0), math.sin(angle0)
    def world(lx, ly, lz):
        return (cx+ca0*lx-sa0*lz, ground+ly, cz+sa0*lx+ca0*lz)
    needle = species == 'needle'
    stem = H >= .56
    # Broadleaf crowns carry most of the group's projected area; a small
    # species-only scale keeps low-elevation coverage close to the old atlas
    # while conifer heights stay near the individual-tree range.
    H *= 1.16 if not needle else 1.07
    # tree.vert stem piece 3, stopped just inside the crown base. A full
    # 0.72 h trunk can show a bare wire through the low-poly crown gaps at
    # this scale; the short stem still connects the crown to the ground.
    # Low under-story fillers have no stem, so the group skyline does not
    # read as a picket fence.
    if stem:
        trunkTop = (.24 if needle else .44)*H
        add_tube(V, N, I, cx, cz, ground, ground+trunkTop, .017*H, .0055*H,
                 .020*H, angle0+random*6.2831853)
    for p in range(3):
        if needle:
            span = (0.238-0.051*p)*(0.91+0.18*random)*H
            py = (0.22+0.20*p)*H
            step = .122*H
            radii = [r*span for r in PINE_R]
            turn = .035*H
        else:
            span = (0.17+0.034*random)*(0.91+0.18*random)*H
            py = (0.41+0.10*p)*H
            step = .126*H
            radii = [r*span for r in OAK_R]
            turn = (.046 if p == 2 else .134)*H
        ta = p*2.39996+random*6.2831853
        tx, tz = math.cos(ta), math.sin(ta)
        # ring vertices in tree-local coordinates, then rotated to world
        rings = []
        for r in range(4):
            ring = []
            for s in range(SIDES):
                az = s*2*math.pi/SIDES + random*6.2831853
                rx, rz = math.cos(az), math.sin(az)
                wob = .87+.13*math.sin(s*2.35619+p*3.94+random*4.2)
                rr = radii[r]*wob
                yy = py+r*step+rr*.20*math.sin(s*2.35619+p*4.4+random*6.2831853)
                lx, lz = rx*rr+tx*turn, rz*rr+tz*turn
                wx, wy, wz = world(lx, yy, lz)
                # Conifer branch sides face outward, not upward. Only the top
                # caps are strongly up-facing, so high-altitude frost stays on
                # exposed crowns instead of whitening every spire side.
                ny = -.08+.10*r if needle else float(r)-1.28
                nx, nz = ca0*rx-sa0*rz, sa0*rx+ca0*rz
                nl = math.sqrt(nx*nx+ny*ny+nz*nz)
                ring.append(add_vertex(V, N, wx, wy, wz, nx/nl, ny/nl, nz/nl))
            rings.append(ring)
        for r in range(3):
            for s in range(SIDES):
                sn = (s+1) % SIDES
                add_triangle(I, rings[r][s], rings[r+1][s], rings[r][sn])
                add_triangle(I, rings[r][sn], rings[r+1][s], rings[r+1][sn])
        # Flat caps use their own up/down normals so top views do not inherit
        # the side normal of the top ring.
        for rr, yc, nsign in ((0, py, -1.), (3, py+3*step, 1.)):
            cap = []
            for s in range(SIDES):
                az = s*2*math.pi/SIDES + random*6.2831853
                rx, rz = math.cos(az), math.sin(az)
                wob = .87+.13*math.sin(s*2.35619+p*3.94+random*4.2)
                rad = radii[rr]*wob
                lx, lz = rx*rad+tx*turn, rz*rad+tz*turn
                wx, wy, wz = world(lx, yc, lz)
                cap.append(add_vertex(V, N, wx, wy, wz, 0, nsign, 0))
            centre = add_vertex(V, N, *world(tx*turn, yc, tz*turn), 0, nsign, 0)
            for s in range(SIDES):
                sn = (s+1) % SIDES
                if nsign > 0:
                    add_triangle(I, centre, cap[s], cap[sn])
                else:
                    add_triangle(I, centre, cap[sn], cap[s])
        # Sparse branch-scale relief. Conifer tufts droop outward from the
        # widest rings; broadleaf tufts are rounder clumps around the lobes.
        if needle:
            for r, count in ((1, 5), (2, 3)):
                for u in range(count):
                    s = int(u*SIDES/count+r*.5) % SIDES
                    az = s*2*math.pi/SIDES + random*6.2831853
                    rx, rz = math.cos(az), math.sin(az)
                    wob = .87+.13*math.sin(s*2.35619+p*3.94+random*4.2)
                    rr = radii[r]*wob
                    yy = py+r*step+rr*.20*math.sin(s*2.35619+p*4.4+random*6.2831853)
                    lx, lz = rx*rr+tx*turn, rz*rr+tz*turn
                    bx, bz = ca0*rx-sa0*rz, sa0*rx+ca0*rz
                    length = (.040+.014*hash01(seed*1009+p*19+r*7+u, 31))*H
                    width = (.011+.003*hash01(seed*1013+p*23+r*13+u, 47))*H
                    px, pyw, pz = world(lx, yy, lz)
                    dl = math.sqrt(bx*bx+.49+bz*bz)
                    add_tuft(V, N, I, px+bx/dl*length*.30, pyw-length*.20,
                             pz+bz/dl*length*.30, bx, -.70, bz, length, width,
                             hash01(seed*1019+p*29+r*17+u, 61))
        else:
            for r, count in ((1, 3), (2, 4)):
                for u in range(count):
                    s = int(u*SIDES/count+r*.5) % SIDES
                    az = s*2*math.pi/SIDES + random*6.2831853
                    rx, rz = math.cos(az), math.sin(az)
                    wob = .87+.13*math.sin(s*2.35619+p*3.94+random*4.2)
                    rr = radii[r]*wob
                    yy = py+r*step+rr*.20*math.sin(s*2.35619+p*4.4+random*6.2831853)
                    lx, lz = rx*rr+tx*turn, rz*rr+tz*turn
                    bx, bz = ca0*rx-sa0*rz, sa0*rx+ca0*rz
                    length = (.032+.012*hash01(seed*1009+p*19+r*7+u, 31))*H
                    width = (.020+.006*hash01(seed*1013+p*23+r*13+u, 47))*H
                    px, pyw, pz = world(lx, yy, lz)
                    dl = math.sqrt(bx*bx+.0784+bz*bz)
                    add_tuft(V, N, I, px+bx/dl*length*.30, pyw+length*.16,
                             pz+bz/dl*length*.30, bx, .28, bz, length, width,
                             hash01(seed*1019+p*29+r*17+u, 61))


def outer_trees():
    """Many smaller actual crowns filling a card for the 100 m lattice.

    The 40 m scene clusters large silhouettes near the middle. At 100 m spacing
    that would leave the wider cell sparse, so this scene packs smaller trees
    across the full +/-EXTENT footprint. Positions and heights are deterministic
    and stay inside the same normal/depth tile bounds as the regular bake.
    """
    trees = []
    salt = 211
    # More, smaller crowns than the regular scene. Conifers dominate, but the
    # deeper rings stay mixed so the 4-6 km tier also has age and species gaps.
    rings = (
        (0.00, 1, .56, .62),
        (.16, 6, .48, .58),
        (.32, 10, .40, .50),
        (.47, 14, .34, .44),
        (.60, 18, .29, .38),
        (.73, 20, .24, .33),
        (.82, 18, .20, .28),
    )
    for ring, (radius, count, hmin, hmax) in enumerate(rings):
        for k in range(count):
            seed = salt + ring*97 + k
            angle = 2*math.pi*k/count + ring*.47 + (hash01(seed,7)-.5)*.22
            r = radius + (hash01(seed,19)-.5)*.03
            species = 'needle' if hash01(seed,29) < .68 else 'broad'
            h = hmin + (hmax-hmin)*hash01(seed,41)
            trees.append((species, math.cos(angle)*r, math.sin(angle)*r, h, 1000+seed))
    return tuple(trees)


OUTER_TREES = outer_trees()


def build(trees=TREES, ground=GROUND):
    V, N, I = [], [], []
    for species, x, z, H, seed in trees:
        add_tree(V, N, I, species, x, z, H, seed, ground)
    return V, N, I


def project(V, N, az, elev):
    sa, ca = math.sin(az), math.cos(az)
    se, ce = math.sin(elev), math.cos(elev)
    toward = (sa*ce, se, ca*ce)
    right = (ca, 0., -sa)
    up = (-sa*se, ce, -ca*se)
    P = []
    for (x, y, z), (nx, ny, nz) in zip(V, N):
        P.append((x*right[0]+z*right[2], x*up[0]+y*up[1]+z*up[2],
                  x*toward[0]+y*toward[1]+z*toward[2],
                  nx*right[0]+nz*right[2],
                  nx*up[0]+ny*up[1]+nz*up[2],
                  nx*toward[0]+ny*toward[1]+nz*toward[2]))
    return P


def bake_view(V, N, I, az, elev):
    SST = TILE*SS
    P = project(V, N, az, elev)
    verts = [((u/EXTENT+1.)*SST*.5, (v/EXTENT+1.)*SST*.5, w, a0, a1, a2)
             for u, v, w, a0, a1, a2 in P]
    depth = [-1e30]*(SST*SST)
    nr = [0.]*(SST*SST); ng = [0.]*(SST*SST); nb = [0.]*(SST*SST)
    eps = -1e-9
    for i0, i1, i2 in I:
        x0, y0, z0, a00, a10, a20 = verts[i0]
        x1, y1, z1, a01, a11, a21 = verts[i1]
        x2, y2, z2, a02, a12, a22 = verts[i2]
        xmin, xmax = min(x0, x1, x2), max(x0, x1, x2)
        ymin, ymax = min(y0, y1, y2), max(y0, y1, y2)
        if xmax < 0 or ymax < 0 or xmin > SST or ymin > SST:
            continue
        xa, xb = max(0, int(math.floor(xmin))), min(SST-1, int(math.ceil(xmax)))
        ya, yb = max(0, int(math.floor(ymin))), min(SST-1, int(math.ceil(ymax)))
        den = (y1-y2)*(x0-x2)+(x2-x1)*(y0-y2)
        if abs(den) < 1e-12:
            continue
        inv = 1./den
        for py in range(ya, yb+1):
            yc = py+.5
            row = py*SST
            for px in range(xa, xb+1):
                xc = px+.5
                w0 = ((y1-y2)*(xc-x2)+(x2-x1)*(yc-y2))*inv
                if w0 < eps:
                    continue
                w1 = ((y2-y0)*(xc-x2)+(x0-x2)*(yc-y2))*inv
                if w1 < eps:
                    continue
                w2 = 1.-w0-w1
                if w2 < eps:
                    continue
                z = w0*z0+w1*z1+w2*z2
                idx = row+px
                if z > depth[idx]:
                    depth[idx] = z
                    a0 = w0*a00+w1*a01+w2*a02
                    a1 = w0*a10+w1*a11+w2*a12
                    a2 = w0*a20+w1*a21+w2*a22
                    if a2 < 0.:
                        a0, a1, a2 = -a0, -a1, -a2
                    total = abs(a0)+abs(a1)+abs(a2)
                    if total < 1e-12:
                        total = 1.
                    nr[idx] = .5+.5*a0/total
                    ng[idx] = .5+.5*a1/total
                    nb[idx] = .5+.5*z
    tile = []
    invn = 1./(SS*SS)
    for y in range(TILE):
        for x in range(TILE):
            sr = sg = sb = sa = 0.
            for sy in range(SS):
                base = (y*SS+sy)*SST+x*SS
                for sx in range(SS):
                    idx = base+sx
                    if depth[idx] > -1e29:
                        sr += nr[idx]; sg += ng[idx]; sb += nb[idx]; sa += 1.
            tile.append((sr*invn, sg*invn, sb*invn, sa*invn))
    return tile


def srgb(x):
    return round(255*(12.92*x if x <= .0031308 else 1.055*x**(1/2.4)-.055))


def bake_all(trees=TREES, ground=GROUND):
    V, N, I = build(trees, ground)
    # The card vertex shader still uses the original +/-EXTENT tile and the
    # depth plane at 2. Fail the bake rather than silently clipping a crown.
    for e in (6, 56):
        for i in range(8):
            for u, v, w, _, _, _ in project(V, N, i*math.pi/4, math.radians(e)):
                assert max(abs(u), abs(v), abs(w)) <= EXTENT + 1e-9
    return [bake_view(V, N, I, i*math.pi/4, math.radians(e))
            for e in (6, 56) for i in range(8)]


def pack(tiles):
    mip = TILE
    packed = bytearray()
    while mip >= 1:
        for tile_y in range(4):
            for y in range(mip):
                for tile_x in range(4):
                    tile = tiles[tile_y*4+tile_x]
                    for r, g, b, a in tile[y*mip:(y+1)*mip]:
                        packed.extend((srgb(r), srgb(g), srgb(b), round(a*255)))
        if mip == 1:
            break
        tiles = [[tuple(sum(tile[(y+dy)*mip+x+dx][c] for dy in (0,1) for dx in (0,1))/4
                        for c in range(4))
                  for y in range(0, mip, 2) for x in range(0, mip, 2)]
                 for tile in tiles]
        mip //= 2
    # 2x2 and 1x1 are not sampled: their texels would span multiple views.
    packed.extend(bytes(20))
    assert len(packed) == 349524
    return bytes(packed)


def main():
    import sys
    assets = Path(__file__).resolve().parents[1].joinpath('assets')
    # --outer-only leaves the checked-in regular atlas untouched; a full run
    # rewrites both deterministic outputs.
    if '--outer-only' not in sys.argv:
        assets.joinpath('grove-impostors.rgba').write_bytes(pack(bake_all()))
    assets.joinpath('grove-outer.rgba').write_bytes(pack(bake_all(OUTER_TREES, GROUND)))


if __name__ == '__main__':
    main()
