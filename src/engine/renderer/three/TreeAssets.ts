import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { createCutoutTexture } from './CutoutTexture';

export const TREE_CARD_WIDTH = 1.18;
const CARD_BOTTOM = -0.12;
const CARD_TOP = 1.19;
export const TREE_CARD_VIEWS = 4;

function paint(geometry: THREE.BufferGeometry, color: number, variation: number): THREE.BufferGeometry {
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
  return g;
}

function assemble(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const mesh = mergeGeometries(parts)!;
  parts.forEach((p) => p.dispose());
  return mesh;
}

function leafSprays(at: THREE.Vector3, radius: number, angle: number, color: number, rand: () => number): THREE.BufferGeometry {
  const vertices: number[] = [];
  for (let i = 0; i < 7; i++) {
    const heading = angle + i * 2.39996 + 0.36 * rand();
    const x = Math.cos(heading), z = Math.sin(heading);
    const distance = radius * (0.62 + 0.2 * rand()), length = radius * (0.30 + 0.24 * rand());
    const y = radius * (0.1 - 0.52 * rand()), width = length * (0.18 + 0.11 * rand());
    const base = at.clone().add(new THREE.Vector3(x * distance, y, z * distance));
    const mid = base.clone().add(new THREE.Vector3(x * length * 0.54, length * 0.08, z * length * 0.54));
    const ridge = mid.clone().add(new THREE.Vector3(0, length * 0.12, 0));
    const tip = base.clone().add(new THREE.Vector3(x * length, -length * 0.21, z * length));
    const a = mid.clone().add(new THREE.Vector3(-z * width, 0, x * width));
    const b = mid.clone().add(new THREE.Vector3(z * width, 0, -x * width));
    // Folded blades instead of a solid sphere edge. Both faces matter when
    // viewed from the forest floor and in the orthographic card bake.
    for (const [u, v, w] of [[base, a, ridge], [ridge, a, tip], [base, ridge, b], [ridge, tip, b]]) {
      vertices.push(...u.toArray(), ...v.toArray(), ...w.toArray(), ...w.toArray(), ...v.toArray(), ...u.toArray());
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  g.computeVertexNormals();
  return paint(g, color, 0.23);
}

function limb(start: THREE.Vector3, end: THREE.Vector3, base: number, tip: number, sides: number): THREE.BufferGeometry {
  const axis = end.clone().sub(start);
  const g = new THREE.CylinderGeometry(tip, base, axis.length(), sides, 1);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis.normalize()));
  g.translate((start.x + end.x) / 2, (start.y + end.y) / 2, (start.z + end.z) / 2);
  return paint(g, 0x685542, 0.26);
}

/** Grow a tapering trunk with a spiral of limbs. Each limb forks upward
 * into foliage clusters, so crowns are attached to the branch skeleton. */
export function buildTreeMesh(seed = 7385): THREE.BufferGeometry {
  const p = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const trunk = [p(0, -0.10, 0), p(-0.022, 0.30, 0.014), p(0.038, 0.58, -0.031), p(0.012, 0.84, 0.001), p(-0.032, 0.99, 0.037)];
  const radii = [0.038, 0.027, 0.020, 0.010, 0.002];
  const parts = trunk.slice(1).map((tip, i) => limb(trunk[i], tip, radii[i], radii[i + 1], 6));
  const shades = [0x31582a, 0x3e6631, 0x4a7335, 0x53793b];
  const cluster = (at: THREE.Vector3, radius: number, angle: number, color: number) => {
    const g = roundCrown(1);
    const positions = g.getAttribute('position');
    for (let v = 0; v < positions.count; v++) {
      const x = positions.getX(v), y = positions.getY(v), z = positions.getZ(v);
      const lobes = 0.89 + 0.12 * Math.sin(9 * x + 7 * z + angle) + 0.12 * Math.cos(7 * y - 5 * z);
      positions.setXYZ(v, x * lobes, y * lobes, z * lobes);
    }
    g.scale(radius, radius * (0.57 + rand() * 0.16), radius * 0.83).rotateY(angle).translate(at.x, at.y, at.z);
    parts.push(paint(g, color, 0.21), leafSprays(at, radius, angle, color, rand));
  };
  for (let i = 0; i < 5; i++) {
    const angle = i * 2.39996 + rand() * 0.35;
    const dx = Math.cos(angle), dz = Math.sin(angle);
    const base = 0.064 + 0.045 * rand();
    parts.push(limb(p(dx * base, -0.08, dz * base), p(-0.009, 0.18, 0), 0.013, 0.020, 3));
    const startY = 0.42 + 0.065 * i + 0.035 * rand();
    const segment = startY < 0.58 ? 1 : 2;
    const start = trunk[segment].clone().lerp(trunk[segment + 1], (startY - trunk[segment].y) / (trunk[segment + 1].y - trunk[segment].y));
    const elbow = start.clone().add(p(dx * 0.14, 0.075, dz * 0.14));
    parts.push(limb(start, elbow, 0.017 - 0.0015 * i, 0.009, 5));
    for (let fork = -1; fork <= 1; fork += 2) {
      const heading = angle + fork * (0.35 + 0.20 * rand());
      const spread = 0.11 + 0.055 * rand() - 0.012 * i;
      const tip = elbow.clone().add(p(Math.cos(heading) * spread, 0.11 + rand() * 0.095, Math.sin(heading) * spread));
      parts.push(limb(elbow, tip, 0.008, 0.002, 4));
      cluster(tip, 0.136 + 0.044 * rand(), heading, shades[Math.floor(rand() * shades.length)]);
    }
  }
  cluster(trunk[4], 0.186, 0, shades[3]);
  const merged = assemble(parts);
  const indexed = mergeVertices(merged);
  merged.dispose();
  return indexed;
}

function roundCrown(detail: number): THREE.BufferGeometry {
  const crown = new THREE.IcosahedronGeometry(1, detail);
  // Smooth normals within each lobe without welding unrelated limbs.
  const p = crown.getAttribute('position'), n = crown.getAttribute('normal');
  for (let i = 0; i < p.count; i++) n.setXYZ(i, p.getX(i), p.getY(i), p.getZ(i));
  return crown;
}

export function buildTreeCard(): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(TREE_CARD_WIDTH, CARD_TOP - CARD_BOTTOM).translate(0, (CARD_TOP + CARD_BOTTOM) * 0.5, 0);
}

/** Orthographic bake of the actual tree mesh. Rasterize back-to-front, with a
 * supersampled canvas so the mip generator receives a clean alpha edge. */
export function bakeTreeCard(tree: THREE.BufferGeometry, angle: number, overhead = false): THREE.DataTexture {
  const side = 192;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = side * 2;
  const ctx = canvas.getContext('2d')!;
  const position = tree.getAttribute('position'), normal = tree.getAttribute('normal'), color = tree.getAttribute('color');
  const index = tree.index!;
  const faces = Array.from({ length: index.count / 3 }, (_, face) => face * 3);
  const sin = Math.sin(angle), cos = Math.cos(angle);
  const depthAt = (i: number) => overhead ? position.getY(i) : position.getX(i) * sin + position.getZ(i) * cos;
  const depth = (i: number) => depthAt(index.getX(i)) + depthAt(index.getX(i + 1)) + depthAt(index.getX(i + 2));
  faces.sort((a, b) => depth(a) - depth(b));
  ctx.scale(2, 2);
  const tint = new THREE.Color();
  const light = new THREE.Vector3(-0.45, 0.75, 0.50).normalize();
  const x = (j: number) => side * (0.5 + (overhead ? position.getX(j) : position.getX(j) * cos - position.getZ(j) * sin) / TREE_CARD_WIDTH);
  const y = (j: number) => side * (overhead ? 0.5 + position.getZ(j) / TREE_CARD_WIDTH : (CARD_TOP - position.getY(j)) / (CARD_TOP - CARD_BOTTOM));
  for (const face of faces) {
    const i = index.getX(face), j = index.getX(face + 1), k = index.getX(face + 2);
    const diffuse = Math.max(0, normal.getX(i) * light.x + normal.getY(i) * light.y + normal.getZ(i) * light.z);
    tint.setRGB(color.getX(i), color.getY(i), color.getZ(i)).multiplyScalar(0.57 + 0.43 * diffuse);
    ctx.fillStyle = ctx.strokeStyle = `#${tint.getHexString()}`;
    ctx.lineWidth = 0.55;
    ctx.beginPath(); ctx.moveTo(x(i), y(i)); ctx.lineTo(x(j), y(j)); ctx.lineTo(x(k), y(k));
    ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  const down = document.createElement('canvas');
  down.width = down.height = side;
  const image = down.getContext('2d')!;
  image.drawImage(canvas, 0, 0, side, side);
  return createCutoutTexture(image.getImageData(0, 0, side, side));
}
