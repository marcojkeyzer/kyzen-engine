import * as THREE from 'three';

export const TREE_RELIEF_CELLS = 16;
export const TREE_RELIEF_TEXELS_PER_CELL = 64;
export const TREE_RELIEF_SLOPE_SCALE = 3.5;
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
function bake(leaf: boolean, variant = 0): THREE.DataTexture {
  const data = new Uint8Array(SIZE * SIZE * 4);
  const surface = new Float32Array(SIZE * SIZE);
  const salt = variant * 997;
  const ox = variant * 0.373, oy = variant * 0.719;
  const blades = Array.from({ length: TREE_RELIEF_CELLS ** 2 }, (_, i) => {
    const x = i % TREE_RELIEF_CELLS, y = Math.floor(i / TREE_RELIEF_CELLS);
    // Two leaves per cell, one large and one small. Each has its own
    // broad/lobed/pointed outline so the tile does not read as one stamp.
    return Array.from({ length: 2 }, (_, layer) => {
      const large = layer === 0;
      const angle = (hash(x, y, 101 + layer * 17 + salt) - 0.5) * 2.0;
      return {
        x: 0.18 + 0.64 * hash(x, y, 102 + layer * 11 + salt),
        y: 0.14 + 0.72 * hash(x, y, 103 + layer * 13 + salt),
        sine: Math.sin(angle), cosine: Math.cos(angle),
        length: (large ? 0.44 : 0.30) + 0.20 * hash(x, y, 104 + layer * 7 + salt),
        width: (large ? 0.20 : 0.15) + 0.13 * hash(x, y, 105 + layer * 5 + salt),
        tint: hash(x, y, 106 + layer * 9 + salt),
        kind: Math.floor(hash(x, y, 107 + layer * 3 + salt) * 3),
      };
    });
  });
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const u = (x + 0.5) / TREE_RELIEF_TEXELS_PER_CELL + ox, v = (y + 0.5) / TREE_RELIEF_TEXELS_PER_CELL + oy;
    const i = y * SIZE + x;
    let shape: number, tone: number, fine: number;
    if (leaf) {
      shape = 0.12 + 0.20 * noise(u, v, 14);
      tone = 0.29;
      fine = shape;
      const ix = Math.floor(u), iy = Math.floor(v);
      for (let gy = iy - 1; gy <= iy + 1; gy++) for (let gx = ix - 1; gx <= ix + 1; gx++) {
        for (const blade of blades[wrapCell(gy) * TREE_RELIEF_CELLS + wrapCell(gx)]) {
          const dx = u - gx - blade.x, dy = v - gy - blade.y;
          const along = (dy * blade.cosine + dx * blade.sine) / blade.length;
          if (Math.abs(along) >= 1) continue;
          const side = (dx * blade.cosine - dy * blade.sine) / blade.width;
          const taper = blade.kind === 2 ? Math.pow(1 - along * along, 1.22)
            : blade.kind === 1 ? Math.pow(1 - along * along, 0.58) : 1 - along * along;
          const lobe = blade.kind === 0 ? 0.72 + 0.28 * Math.abs(Math.sin(3 * Math.PI * (along + 1))) : 1;
          const serration = blade.kind === 1 ? 0.94 + 0.06 * Math.cos(11 * Math.PI * (along + 1)) : 1;
          const edge = taper * lobe * serration - Math.abs(side) * (0.86 + 0.18 * along);
          if (edge <= 0) continue;
          const dome = smooth(0, 0.46, edge);
          const vein = 1 - smooth(0.01, 0.12, Math.abs(side));
          const ribsPhase = (along - 0.34 * Math.abs(side)) * 4.5;
          const ribs = (1 - smooth(0.02, 0.20, Math.abs(ribsPhase - Math.round(ribsPhase)))) * dome;
          const margin = 1 - smooth(0.03, 0.28, edge);
          const height = 0.14 + dome * (0.28 + 0.48 * blade.tint) * (0.80 + 0.20 * along)
            + dome * (0.07 * vein + 0.045 * ribs);
          if (height <= shape) continue;
          shape = height;
          tone = mix(0.22, 0.42 + 0.34 * blade.tint + 0.20 * vein + 0.12 * ribs - 0.18 * margin, dome);
          fine = shape + dome * (0.12 * vein + 0.07 * ribs - 0.05 * margin);
        }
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
  texture.name = leaf ? `SSDM leaf clusters and veins ${variant + 1}` : 'SSDM bark plates and fibers';
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

export function createTreeReliefTextures() {
  return { bark: bake(false), leaf: bake(true, 0), leaf2: bake(true, 1), leaf3: bake(true, 2) };
}
