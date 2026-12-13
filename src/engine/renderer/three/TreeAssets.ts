import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { createCutoutTexture } from './CutoutTexture';
import { LEAF_STYLES, type TreeShape } from '../../settings/TreeTypes';

export const TREE_CARD_WIDTH = 1.44;
export const TREE_CARD_BOTTOM = -0.35;
export const TREE_CARD_TOP = 1.38;
export const TREE_CARD_VIEWS = 4;
export const TREE_CARD_LAYERS = TREE_CARD_VIEWS + 1; // cardinal sides and crown; diagonal sides are in a second array

/** Layered manual mips preserve each species silhouette without atlas bleed. */
export function packTreeCards(cards: readonly ReturnType<typeof createCutoutTexture>[]): THREE.CompressedArrayTexture {
  const levels = cards[0].mipmaps.map(({ width, height }, level) => {
    const row = width * 4;
    const data = new Uint8Array(cards.length * row * height);
    cards.forEach((card, layer) => {
      const source = card.mipmaps[level].data;
      for (let y = 0; y < height; y++) {
        data.set(source.subarray(y * row, (y + 1) * row), (layer * height + height - 1 - y) * row);
      }
    });
    return { data, width, height };
  });
  // Three r170's layered compressed texture path also explicitly handles
  // raw RGBA mip levels. DataArrayTexture only uploads level zero in r170.
  const atlas = new THREE.CompressedArrayTexture(levels, levels[0].width, levels[0].height, cards.length,
    THREE.RGBAFormat as unknown as THREE.CompressedPixelFormat);
  atlas.colorSpace = THREE.SRGBColorSpace;
  atlas.minFilter = THREE.LinearMipmapLinearFilter;
  atlas.magFilter = THREE.LinearFilter;
  atlas.needsUpdate = true;
  return atlas;
}

function paint(geometry: THREE.BufferGeometry, color: number, variation: number, foliage = false): THREE.BufferGeometry {
  const g = geometry.index ? geometry.toNonIndexed() : geometry;
  if (g !== geometry) geometry.dispose();
  g.deleteAttribute('uv');
  const p = g.getAttribute('position');
  const colors = new Float32Array(p.count * 3);
  const tint = new THREE.Color(color);
  for (let i = 0; i < p.count; i++) {
    // Shared vertices must also share color so the GPU can cache their work.
    const gain = 1 + variation * Math.sin(61 * p.getX(i) + 47 * p.getY(i) + 37 * p.getZ(i));
    colors[3 * i] = tint.r * gain; colors[3 * i + 1] = tint.g * gain; colors[3 * i + 2] = tint.b * gain;
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  g.setAttribute('aFoliage', new THREE.Float32BufferAttribute(new Float32Array(p.count).fill(Number(foliage)), 1));
  return g;
}

function assemble(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const mesh = mergeGeometries(parts)!;
  parts.forEach((p) => p.dispose());
  return mesh;
}

function leafSprays(at: THREE.Vector3, radius: number, angle: number, color: number, style: typeof LEAF_STYLES[number], rand: () => number): THREE.BufferGeometry {
  const vertices: number[] = [];
  for (let i = 0; i < 7; i++) {
    const heading = angle + i * 2.39996 + 0.36 * rand();
    const x = Math.cos(heading), z = Math.sin(heading);
    const distance = radius * (0.62 + 0.2 * rand()), length = radius * (0.30 + 0.24 * rand());
    const y = radius * (0.1 - 0.52 * rand());
    const width = length * (0.18 + 0.11 * rand()) * (style === 'Needles' ? 0.25 : style === 'Fan' ? 1.65 : style === 'Rounded' ? 1.3 : 1);
    // Sink the blade stem into the crown even for narrow or vertically
    // compressed clusters.
    const base = at.clone().add(new THREE.Vector3(x * distance * 0.30, y * 0.10, z * distance * 0.30));
    const center = style === 'Fan' ? 0.81 : style === 'Rounded' ? 0.61 : 0.54;
    const mid = base.clone().add(new THREE.Vector3(x * length * center, length * 0.08, z * length * center));
    const ridge = mid.clone().add(new THREE.Vector3(0, length * 0.12, 0));
    const tip = base.clone().add(new THREE.Vector3(x * length, -length * 0.21, z * length));
    const a = mid.clone().add(new THREE.Vector3(-z * width, 0, x * width));
    const b = mid.clone().add(new THREE.Vector3(z * width, 0, -x * width));
    // Folded blades instead of a solid sphere edge. Both faces matter when
    // viewed from the forest floor and in the orthographic card bake.
    const faces = style === 'Fan' || style === 'Rounded'
      ? [[base, a, ridge], [ridge, a, tip.clone().add(a.clone().sub(mid).multiplyScalar(0.50))],
        [base, ridge, b], [ridge, tip.clone().add(b.clone().sub(mid).multiplyScalar(0.50)), b],
        [ridge, tip.clone().add(a.clone().sub(mid).multiplyScalar(0.50)), tip],
        [ridge, tip, tip.clone().add(b.clone().sub(mid).multiplyScalar(0.50))]]
      : [[base, a, ridge], [ridge, a, tip], [base, ridge, b], [ridge, tip, b]];
    for (const [u, v, w] of faces) {
      vertices.push(...u.toArray(), ...v.toArray(), ...w.toArray(), ...w.toArray(), ...v.toArray(), ...u.toArray());
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  g.computeVertexNormals();
  return paint(g, color, 0.23, true);
}

function limb(start: THREE.Vector3, end: THREE.Vector3, base: number, tip: number, sides: number, bark = 0x685542): THREE.BufferGeometry {
  const axis = end.clone().sub(start);
  const g = new THREE.CylinderGeometry(tip, base, axis.length(), sides, 1);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis.normalize()));
  g.translate((start.x + end.x) / 2, (start.y + end.y) / 2, (start.z + end.z) / 2);
  return paint(g, bark, 0.26);
}

function randomSequence(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

/** Grow a tapering trunk with a spiral of limbs. Each limb forks upward
 * into foliage clusters, so crowns are attached to the branch skeleton. */
export function buildTreeMesh(shape: TreeShape): THREE.BufferGeometry {
  const { bend, thickness, branches, seed, branchStart, branchRise, crownTaper, foliageSize, foliageStretch, foliageColor, barkColor } = shape;
  const style = LEAF_STYLES[shape.leaves];
  const p = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const rand = randomSequence(seed), leafRand = randomSequence(seed ^ 0x9e3779b1);
  const trunk = [p(0, -0.10, 0), p(-0.022, 0.30, 0.014), p(0.038, 0.58, -0.031), p(0.012, 0.84, 0.001), p(-0.032, 0.99, 0.037)];
  trunk.forEach((point) => { point.x *= bend; point.z *= bend; });
  const trunkAt = (y: number) => {
    const i = trunk.findIndex((point, i) => i > 0 && y <= point.y) - 1;
    return trunk[i].clone().lerp(trunk[i + 1], (y - trunk[i].y) / (trunk[i + 1].y - trunk[i].y));
  };
  const radii = [0.038, 0.027, 0.020, 0.010, 0.002].map((r) => r * thickness);
  const parts = trunk.slice(1).map((tip, i) => limb(trunk[i], tip, radii[i], radii[i + 1], 6, barkColor));
  const tint = new THREE.Color(foliageColor);
  const cluster = (at: THREE.Vector3, radius: number, angle: number) => {
    const brightness = 0.78 + 0.44 * leafRand();
    addCluster(parts, at, radius * foliageSize, angle, tint.clone().multiplyScalar(brightness).getHex(), style, foliageStretch, leafRand);
  };
  for (let i = 0; i < 5; i++) {
    const angle = i * 2.39996, base = 0.065 + 0.025 * rand();
    parts.push(limb(p(Math.cos(angle) * base, -0.08, Math.sin(angle) * base), trunkAt(0.18),
      0.013 * thickness, 0.020 * thickness, 3, barkColor));
  }
  const lastBranch = Math.max(branchStart + 0.10, 0.88 - Math.max(0, branchRise));
  for (let i = 0; i < branches; i++) {
    const angle = i * 2.39996 + rand() * 0.35;
    const dx = Math.cos(angle), dz = Math.sin(angle), t = i / Math.max(1, branches - 1);
    const taper = Math.max(0.06, 1 - crownTaper * t);
    const start = trunkAt(THREE.MathUtils.lerp(branchStart, lastBranch, t) + 0.015 * rand());
    const sweep = bend * 0.027 * Math.sin(i * 2.4) * taper;
    const elbow = start.clone().add(p(dx * 0.14 * taper - dz * sweep, branchRise * 0.44, dz * 0.14 * taper + dx * sweep));
    parts.push(limb(start, elbow, (0.017 - 0.006 * t) * thickness, 0.009 * thickness, 5, barkColor));
    for (let fork = -1; fork <= 1; fork += 2) {
      const heading = angle + fork * (0.22 + bend * 0.13 + 0.20 * rand());
      const spread = (0.11 + 0.055 * rand()) * taper + 0.007;
      const tip = elbow.clone().add(p(Math.cos(heading) * spread, branchRise * (0.45 + rand() * 0.23), Math.sin(heading) * spread));
      cluster(tip, (0.136 + 0.033 * rand()) * (0.40 + 0.60 * taper), heading);
      parts.push(limb(elbow, tip, 0.008 * thickness, 0.002 * thickness, 4, barkColor));
    }
  }
  cluster(trunkAt(0.96), 0.17 * (1 - crownTaper * 0.74), 0);
  const merged = assemble(parts);
  const indexed = mergeVertices(merged);
  merged.dispose();
  return indexed;
}

function addCluster(parts: THREE.BufferGeometry[], at: THREE.Vector3, radius: number, angle: number, color: number,
                    style: typeof LEAF_STYLES[number], stretch: number, rand: () => number): void {
  if (style === 'Bare') return;
  const shape = style === 'Rounded' ? [0.94, 0.92, 0.90] : style === 'Pointed' ? [0.68, 1, 0.68] :
    style === 'Needles' ? [0.78, 0.64, 0.78] : style === 'Fan' ? [1.02, 0.64, 0.69] : [1, 1, 0.83];
  const g = style === 'Pointed' ? new THREE.OctahedronGeometry(1) : roundCrown(1);
  const positions = g.getAttribute('position');
  for (let v = 0; v < positions.count; v++) {
    const x = positions.getX(v), y = positions.getY(v), z = positions.getZ(v);
    const lobes = 0.89 + 0.12 * Math.sin(9 * x + 7 * z + angle) + 0.12 * Math.cos(7 * y - 5 * z);
    positions.setXYZ(v, x * lobes, y * lobes, z * lobes);
  }
  g.scale(radius * shape[0], radius * stretch * (shape[1] + rand() * 0.12), radius * shape[2]).rotateY(angle).translate(at.x, at.y, at.z);
  parts.push(paint(g, color, 0.21, true), leafSprays(at, radius, angle, color, style, rand));
}

function roundCrown(detail: number): THREE.BufferGeometry {
  const crown = new THREE.IcosahedronGeometry(1, detail);
  // Smooth normals within each lobe without welding unrelated limbs.
  const p = crown.getAttribute('position'), n = crown.getAttribute('normal');
  for (let i = 0; i < p.count; i++) n.setXYZ(i, p.getX(i), p.getY(i), p.getZ(i));
  return crown;
}

export function buildTreeCard(): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(TREE_CARD_WIDTH, TREE_CARD_TOP - TREE_CARD_BOTTOM).translate(0, (TREE_CARD_TOP + TREE_CARD_BOTTOM) * 0.5, 0);
}

/** Orthographic, depth-tested bake of mesh albedo and object-space normals.
 * Four samples per pixel preserve thin silhouettes without stroking branches. */
export function bakeTreeCard(tree: THREE.BufferGeometry, angle: number, overhead = false,
                             span = TREE_CARD_WIDTH, grove = false) {
  const width = 128, size = 2 * width;
  const position = tree.getAttribute('position'), normals = tree.getAttribute('normal'), colors = tree.getAttribute('color');
  const foliage = tree.getAttribute('aFoliage');
  const index = tree.index!;
  const sin = Math.sin(angle), cos = Math.cos(angle);
  const x = new Float32Array(position.count), y = new Float32Array(position.count), z = new Float32Array(position.count);
  for (let i = 0; i < x.length; i++) {
    const px = position.getX(i), py = position.getY(i), pz = position.getZ(i);
    x[i] = size * (0.5 + (overhead ? px : px * cos - pz * sin) / span);
    y[i] = size * (overhead ? 0.5 + pz / span : (TREE_CARD_TOP - py) / (TREE_CARD_TOP - TREE_CARD_BOTTOM));
    z[i] = overhead ? py : px * sin + pz * cos;
  }
  const depth = new Float32Array(size * size).fill(-Infinity);
  const samples = new Float32Array(depth.length * 7);
  for (let face = 0; face < index.count; face += 3) {
    const a = index.getX(face), b = index.getX(face + 1), c = index.getX(face + 2);
    const bx = x[b] - x[a], by = y[b] - y[a], cx = x[c] - x[a], cy = y[c] - y[a];
    const det = bx * cy - by * cx;
    if (det >= -1e-6) continue; // same front faces as the mesh (image Y points down)
    const hiX = Math.min(size - 1, Math.floor(Math.max(x[a], x[b], x[c])));
    const hiY = Math.min(size - 1, Math.floor(Math.max(y[a], y[b], y[c])));
    const loX = Math.max(0, Math.floor(Math.min(x[a], x[b], x[c])));
    const loY = Math.max(0, Math.floor(Math.min(y[a], y[b], y[c])));
    for (let row = loY; row <= hiY; row++) for (let col = loX; col <= hiX; col++) {
      const dx = col + 0.5 - x[a], dy = row + 0.5 - y[a];
      const w = (bx * dy - by * dx) / det, v = (dx * cy - dy * cx) / det, u = 1 - v - w;
      if (Math.min(u, v, w) < 0) continue;
      const p = row * size + col, d = u * z[a] + v * z[b] + w * z[c];
      if (d <= depth[p] || (overhead && d < 0.0)) continue;
      depth[p] = d;
      for (let k = 0; k < 3; k++) {
        samples[7 * p + k] = u * colors.getComponent(a, k) + v * colors.getComponent(b, k) + w * colors.getComponent(c, k);
        samples[7 * p + 3 + k] = u * normals.getComponent(a, k) + v * normals.getComponent(b, k) + w * normals.getComponent(c, k);
      }
      samples[7 * p + 6] = foliage.getX(a);
    }
  }
  const albedo = new Uint8ClampedArray(width * width * 4), normal = new Uint8ClampedArray(albedo.length);
  let leafWeight = new Float32Array(grove ? 0 : width * width), coverageWeight = new Float32Array(leafWeight.length);
  const encode = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  let area = 0, radius = 0;
  for (let row = 0; row < width; row++) for (let col = 0; col < width; col++) {
    const base = 2 * (row * size + col), p = 4 * (row * width + col);
    let count = 0, r = 0, g = 0, b = 0, nx = 0, ny = 0, nz = 0, leaves = 0;
    for (const i of [base, base + 1, base + size, base + size + 1]) {
      if (depth[i] === -Infinity) continue;
      count++;
      r += samples[7 * i]; g += samples[7 * i + 1]; b += samples[7 * i + 2];
      nx += samples[7 * i + 3]; ny += samples[7 * i + 4]; nz += samples[7 * i + 5];
      leaves += samples[7 * i + 6];
    }
    if (!count) continue;
    albedo[p] = encode(r / count); albedo[p+1] = encode(g / count); albedo[p+2] = encode(b / count);
    const len = Math.hypot(nx, ny, nz) || 1;
    normal[p] = encode(0.5 + 0.5 * nx / len); normal[p+1] = encode(0.5 + 0.5 * ny / len); normal[p+2] = encode(0.5 + 0.5 * nz / len);
    albedo[p+3] = normal[p+3] = 255 * count * 0.25;
    if (!grove) {
      leafWeight[p / 4] = leaves;
      coverageWeight[p / 4] = count;
    }
    if (overhead && count >= 2) {
      area++;
      radius = Math.max(radius, Math.hypot(col + 0.5 - width / 2, row + 0.5 - width / 2));
    }
  }
  const surface = createCutoutTexture({ width, height: width, data: normal }, undefined, !grove);
  // RGB normals have already been filtered using silhouette coverage. Only
  // albedo needs cutout alpha at render time; reuse normal alpha for the
  // fraction of visible samples that are leaves, rather than bark.
  for (const mip of grove ? [] : surface.mipmaps) {
    for (let i = 0; i < coverageWeight.length; i++) {
      mip.data[4 * i + 3] = coverageWeight[i] > 0 ? Math.round(255 * leafWeight[i] / coverageWeight[i]) : 128;
    }
    if (mip.width === 1) break;
    const nextWidth = mip.width / 2;
    const nextLeaves = new Float32Array(nextWidth ** 2), nextCoverage = new Float32Array(nextLeaves.length);
    for (let y = 0; y < nextWidth; y++) for (let x = 0; x < nextWidth; x++) {
      const i = 2 * (y * mip.width + x), j = y * nextWidth + x;
      nextLeaves[j] = leafWeight[i] + leafWeight[i + 1] + leafWeight[i + mip.width] + leafWeight[i + mip.width + 1];
      nextCoverage[j] = coverageWeight[i] + coverageWeight[i + 1] + coverageWeight[i + mip.width] + coverageWeight[i + mip.width + 1];
    }
    leafWeight = nextLeaves;
    coverageWeight = nextCoverage;
  }
  return { albedo: createCutoutTexture({ width, height: width, data: albedo }, undefined, !grove), normal: surface,
    area: area * (span / width) ** 2, radius: (radius + 1) * span / width };
}
