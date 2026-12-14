import * as THREE from 'three';

const SIZE = 512;
const TILE = 256;

function hash(x: number, y: number, seed = 0): number {
  let h = Math.imul(x | 0, 0x9e3779b1) ^ Math.imul(y | 0, 0x85ebca77) ^ seed;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 8) / 16777216;
}
const sat = (v: number) => Math.max(0, Math.min(1, v));
function noise(x: number, y: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  return (hash(ix, iy) * (1 - ux) + hash(ix + 1, iy) * ux) * (1 - uy)
    + (hash(ix, iy + 1) * (1 - ux) + hash(ix + 1, iy + 1) * ux) * uy;
}
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const t = sat(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

function rock(x: number, y: number): [number, number, number] {
  const dx = x - 0.5, dy = (y - 0.52) * 0.82;
  const r = Math.hypot(dx, dy);
  const radius = 0.30 + 0.055 * noise(x * 9, y * 9) + 0.025 * noise(x * 23, y * 21);
  if (r > radius) return [0, 0, 0];
  const dome = Math.pow(1 - r / radius, 0.62);
  const cracks = 0.72 + 0.28 * smoothStep(0.03, 0.28, Math.abs(noise(x * 15, y * 15) - 0.5));
  const height = dome * (0.70 + 0.30 * noise(x * 11, y * 11)) * cracks;
  return [sat(height), noise(x * 8, y * 8), 1];
}

function stick(x: number, y: number): [number, number, number] {
  const d = Math.min(
    segmentDistance(x, y, 0.17, 0.63, 0.82, 0.43),
    segmentDistance(x, y, 0.43, 0.52, 0.66, 0.23) + 0.018,
    segmentDistance(x, y, 0.31, 0.55, 0.22, 0.30) + 0.022,
  );
  const width = 0.047 + 0.010 * noise(x * 18, y * 18);
  if (d > width) return [0, 0, 0];
  const bark = 0.78 + 0.22 * smoothStep(0.02, 0.15, Math.abs(noise(x * 40, y * 6) - 0.5));
  return [sat((1 - d / width) * 0.55 * bark), noise(x * 12, y * 12), 1];
}


function smoothStep(a: number, b: number, v: number): number {
  const t = sat((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/** Four tileable atlas cells: rock, stick, empty, empty. R is height,
 * G is a tint/detail mask, A is coverage. No 3D litter geometry is used. */
export function createLitterTexture(): THREE.DataTexture {
  const data = new Uint8Array(SIZE * SIZE * 4);
  for (let py = 0; py < SIZE; py++) for (let px = 0; px < SIZE; px++) {
    const tile = (px / TILE) | 0, row = (py / TILE) | 0;
    const x = (px % TILE + 0.5) / TILE, y = (py % TILE + 0.5) / TILE;
    let shape: [number, number, number] = [0, 0, 0];
    if (tile === 0 && row === 0) shape = rock(x, y);
    else if (tile === 1 && row === 0) shape = stick(x, y);
    const i = 4 * (py * SIZE + px);
    data[i] = Math.round(255 * shape[0]);
    data[i + 1] = Math.round(255 * shape[1]);
    data[i + 2] = 0;
    data[i + 3] = Math.round(255 * shape[2]);
  }
  const texture = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
  texture.name = 'SSDM ground litter atlas';
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}
