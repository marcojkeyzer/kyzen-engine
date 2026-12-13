import * as THREE from 'three';

export const TREE_RELIEF_CELLS = 16;
export const TREE_RELIEF_TEXELS_PER_CELL = 32;
export const TREE_RELIEF_SLOPE_SCALE = 4;
const SIZE = TREE_RELIEF_CELLS * TREE_RELIEF_TEXELS_PER_CELL;
const mask = SIZE - 1;
const wrapCell = (i: number) => i & (TREE_RELIEF_CELLS - 1);
const saturate = (v: number) => Math.max(0, Math.min(1, v));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, v: number) => {
  const t = saturate((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};

function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(wrapCell(x), 0x9e3779b1) ^ Math.imul(wrapCell(y), 0x85ebca77) ^ seed;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 8) / 16777216;
}

function noise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x), iy = Math.floor(y);
  const sx = smooth(0, 1, x - ix), sy = smooth(0, 1, y - iy);
  return mix(mix(hash(ix, iy, seed), hash(ix + 1, iy, seed), sx),
    mix(hash(ix, iy + 1, seed), hash(ix + 1, iy + 1, seed), sx), sy);
}

/** R: shape used by the grid; G: material tint; BA: signed micro-slope.
 * Bake sharp details once, then let hardware mips average them as they recede. */
function bake(leaf: boolean): THREE.DataTexture {
  const data = new Uint8Array(SIZE * SIZE * 4);
  const surface = new Float32Array(SIZE * SIZE);
  const blades = Array.from({ length: TREE_RELIEF_CELLS ** 2 }, (_, i) => {
    const x = i % TREE_RELIEF_CELLS, y = Math.floor(i / TREE_RELIEF_CELLS);
    const angle = (hash(x, y, 101) - 0.5) * 2.0;
    return { x: 0.24 + 0.52 * hash(x, y, 102), y: 0.18 + 0.64 * hash(x, y, 103),
      sine: Math.sin(angle), cosine: Math.cos(angle), length: 0.4 + 0.24 * hash(x, y, 104),
      width: 0.19 + 0.15 * hash(x, y, 105), tint: hash(x, y, 106) };
  });
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const u = (x + 0.5) / TREE_RELIEF_TEXELS_PER_CELL, v = (y + 0.5) / TREE_RELIEF_TEXELS_PER_CELL;
    const i = y * SIZE + x;
    let shape: number, tone: number, fine: number;
    if (leaf) {
      shape = 0.12 + 0.2 * noise(u, v, 14);
      tone = 0.29;
      fine = shape;
      const ix = Math.floor(u), iy = Math.floor(v);
      for (let gy = iy - 1; gy <= iy + 1; gy++) for (let gx = ix - 1; gx <= ix + 1; gx++) {
        const blade = blades[wrapCell(gy) * TREE_RELIEF_CELLS + wrapCell(gx)];
        const dx = u - gx - blade.x, dy = v - gy - blade.y;
        const along = (dy * blade.cosine + dx * blade.sine) / blade.length;
        if (Math.abs(along) >= 1) continue;
        const side = (dx * blade.cosine - dy * blade.sine) / blade.width;
        const edge = 1 - along * along - Math.abs(side) * (0.92 + 0.22 * along);
        if (edge <= 0) continue;
        const dome = smooth(0, 0.48, edge);
        const height = 0.16 + dome * (0.34 + 0.36 * blade.tint) * (0.83 + 0.17 * along);
        if (height <= shape) continue;
        const vein = 1 - smooth(0.01, 0.14, Math.abs(side));
        const ribsPhase = (along - 0.36 * Math.abs(side)) * 3.5;
        const ribs = (1 - smooth(0.02, 0.22, Math.abs(ribsPhase - Math.round(ribsPhase)))) * dome;
        shape = height;
        tone = mix(0.29, 0.38 + 0.36 * blade.tint + 0.16 * vein + 0.10 * ribs, dome);
        fine = shape + dome * (0.065 * vein + 0.04 * ribs);
      }
    } else {
      const drift = 0.68 * (noise(u, v, 21) - 0.5) + 0.20 * (noise(3 * u, v, 22) - 0.5);
      const ridge = u + drift;
      const seam = Math.abs(ridge - Math.round(ridge));
      const splits = v + 0.57 * noise(2 * u, v, 23) + 0.17 * noise(5 * u, 3 * v, 24);
      const joint = Math.abs(splits - Math.round(splits));
      const plate = smooth(0.025, 0.24, seam) * mix(0.45, 1, smooth(0.015, 0.17, joint));
      const flake = noise(3 * u, 5 * v, 25);
      const fiber = noise(11 * ridge, 2 * v, 26);
      shape = 0.09 + plate * (0.43 + 0.37 * noise(u, v, 27));
      tone = 0.26 + 0.39 * plate + 0.17 * flake + 0.12 * fiber;
      fine = shape + 0.11 * flake + 0.10 * fiber;
    }
    data[4 * i] = Math.round(255 * saturate(shape));
    data[4 * i + 1] = Math.round(255 * saturate(tone));
    surface[i] = fine;
  }
  const encode = (slope: number) => Math.round(128 + 127 * Math.max(-1, Math.min(1, slope / TREE_RELIEF_SLOPE_SCALE)));
  const derivative = TREE_RELIEF_TEXELS_PER_CELL * 0.5;
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const i = 4 * (y * SIZE + x);
    data[i + 2] = encode((surface[y * SIZE + ((x + 1) & mask)] - surface[y * SIZE + ((x - 1) & mask)]) * derivative);
    data[i + 3] = encode((surface[((y + 1) & mask) * SIZE + x] - surface[((y - 1) & mask) * SIZE + x]) * derivative);
  }
  const texture = new THREE.DataTexture(data, SIZE, SIZE);
  texture.name = leaf ? 'SSDM leaf clusters and veins' : 'SSDM bark plates and fibers';
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

export function createTreeReliefTextures() {
  return { bark: bake(false), leaf: bake(true) };
}
