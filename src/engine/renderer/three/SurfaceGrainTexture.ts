import * as THREE from 'three';

const CELLS = 128;
const TEXELS_PER_CELL = 4;

// Match the procedural detail hash at integer lattice points, wrapping the
// lattice for a seamless tile. Terrain height and classification never use it.
function latticeValue(x: number, y: number): number {
  let h = Math.imul((x & (CELLS - 1)) * 16, 0x9e3779b1) ^ Math.imul((y & (CELLS - 1)) * 16, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 8) / 16777216;
}

/** Bake visual grain (R) and its signed slopes (GB) into one linear-data
 * tile. Hardware averages the value and slopes together in the mip chain. */
export function createSurfaceGrainTexture(): THREE.DataTexture {
  const size = CELLS * TEXELS_PER_CELL;
  const data = new Uint8Array(size * size * 4);
  for (let cy = 0; cy < CELLS; cy++) {
    for (let cx = 0; cx < CELLS; cx++) {
      const a = latticeValue(cx, cy), b = latticeValue(cx + 1, cy);
      const c = latticeValue(cx, cy + 1), d = latticeValue(cx + 1, cy + 1);
      for (let y = 0; y < TEXELS_PER_CELL; y++) {
        const fy = (y + 0.5) / TEXELS_PER_CELL;
        const wy = fy * fy * (3 - 2 * fy);
        const left = a + (c - a) * wy, right = b + (d - b) * wy;
        for (let x = 0; x < TEXELS_PER_CELL; x++) {
          const fx = (x + 0.5) / TEXELS_PER_CELL;
          const wx = fx * fx * (3 - 2 * fx);
          const i = 4 * ((cy * TEXELS_PER_CELL + y) * size + cx * TEXELS_PER_CELL + x);
          data[i] = Math.round(255 * (left + (right - left) * wx));
          // Cubic value noise slopes are in [-1.5, 1.5]; byte 128 is neutral.
          data[i + 1] = Math.round(128 + 84 * 6 * fx * (1 - fx) * (right - left));
          data[i + 2] = Math.round(128 + 84 * 6 * fy * (1 - fy) * (c - a + (d - b - c + a) * wx));
          data[i + 3] = 255;
        }
      }
    }
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.name = 'Surface grain (value + slopes)';
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

/** Coordinates and pixel footprint are measured in noise cells. Explicit LOD
 * also works in material branches and after SSDM discards. */
export const SURFACE_GRAIN_GLSL = /* glsl */ `
  uniform sampler2D uSurfaceGrain;

  vec3 mipSurfaceGrain(vec2 point, float cellFootprint){
    float lod = log2(max(1.0, cellFootprint * ${TEXELS_PER_CELL}.0));
    vec3 grain = textureLod(uSurfaceGrain, point / ${CELLS}.0, lod).rgb;
    return vec3(grain.r, (grain.gb * 255.0 - 128.0) / 84.0);
  }
`;
