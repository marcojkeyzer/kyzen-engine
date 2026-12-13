import * as THREE from 'three';

export const FOLIAGE_ALPHA_CUTOFF = 0.5;

interface RgbaImage {
  readonly data: Uint8Array | Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

interface MipLevel {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}

const srgbToLinear = Float32Array.from({ length: 256 }, (_, byte) => {
  const v = byte / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});

function linearToByte(v: number): number {
  return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
}

/** Downsample in linear light using alpha-weighted color. An area filter
 * includes the full source image even when a mip has odd dimensions. */
function downsample(src: MipLevel): MipLevel {
  const width = Math.max(1, Math.floor(src.width / 2));
  const height = Math.max(1, Math.floor(src.height / 2));
  const data = new Uint8Array(width * height * 4);
  const dx = src.width / width, dy = src.height / height;
  for (let y = 0; y < height; y++) {
    const top = y * dy, bottom = (y + 1) * dy;
    for (let x = 0; x < width; x++) {
      const left = x * dx, right = (x + 1) * dx;
      let a = 0, r = 0, g = 0, b = 0;
      for (let sy = Math.floor(top); sy < Math.min(src.height, Math.ceil(bottom)); sy++) {
        const wy = Math.min(sy + 1, bottom) - Math.max(sy, top);
        for (let sx = Math.floor(left); sx < Math.min(src.width, Math.ceil(right)); sx++) {
          const wx = Math.min(sx + 1, right) - Math.max(sx, left);
          const i = 4 * (sy * src.width + sx);
          const w = wx * wy * src.data[i + 3];
          a += w;
          r += srgbToLinear[src.data[i]] * w;
          g += srgbToLinear[src.data[i + 1]] * w;
          b += srgbToLinear[src.data[i + 2]] * w;
        }
      }
      const i = 4 * (y * width + x);
      if (a > 0) {
        data[i] = linearToByte(r / a);
        data[i + 1] = linearToByte(g / a);
        data[i + 2] = linearToByte(b / a);
        data[i + 3] = Math.round(a / (dx * dy));
      }
    }
  }
  return { data, width, height };
}

function countCovered(data: Uint8Array, threshold: number): number {
  let count = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] >= threshold) count++;
  return count;
}

/** Pick the alpha scale whose texel-center coverage is closest to the base
 * level. Equal-alpha texels stay equal; tiny mips can't match every fraction. */
function alphaScale(data: Uint8Array, threshold: number, target: number): number {
  const rawError = Math.abs(countCovered(data, threshold) - target);
  if (rawError < 0.5) return 1;
  const histogram = new Uint32Array(256);
  for (let i = 3; i < data.length; i += 4) histogram[data[i]]++;
  let count = 0, best = 1, error = rawError;
  const boundary = threshold - 0.5; // Alpha is rounded back to an 8-bit channel.
  for (let alpha = 255; alpha > 0; alpha--) {
    if (!histogram[alpha]) continue;
    const before = (boundary - 1e-6) / alpha;
    const after = (boundary + 1e-6) / alpha;
    for (const [coverage, scale] of [[count, before], [count + histogram[alpha], after]]) {
      const delta = Math.abs(coverage - target);
      if (delta < error || (delta === error && Math.abs(scale - 1) < Math.abs(best - 1))) {
        error = delta;
        best = scale;
      }
    }
    count += histogram[alpha];
  }
  return best;
}

/** Give transparent edge texels a neighboring leaf color. This keeps
 * bilinear filtering from pulling black or a matte into the cutout edge. */
function finishLevel(raw: MipLevel, scale: number): MipLevel {
  const { width, height } = raw;
  const data = new Uint8Array(raw.data);
  const known = new Uint8Array(width * height);
  for (let p = 0; p < known.length; p++) {
    const i = 4 * p;
    if (raw.data[i + 3] > 0) {
      known[p] = 1;
      data[i + 3] = Math.min(255, Math.round(raw.data[i + 3] * scale));
    }
  }
  // Flood leaf colour outward. A single ring still left transparent black
  // inside the card, which bilinear/mip filtering pulled into distant crowns
  // as black speckles. Four rings are enough to cover the filter footprint.
  for (let pass = 0; pass < 4; pass++) {
    let filled = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (known[p]) continue;
        let neighbor = -1, bestAlpha = -1;
        for (let sy = Math.max(0, y - 1); sy <= Math.min(height - 1, y + 1); sy++) {
          for (let sx = Math.max(0, x - 1); sx <= Math.min(width - 1, x + 1); sx++) {
            const q = sy * width + sx;
            if (!known[q]) continue;
            const alpha = raw.data[4 * q + 3];
            if (alpha > bestAlpha) { bestAlpha = alpha; neighbor = q; }
          }
        }
        if (neighbor < 0) continue;
        const i = 4 * p, j = 4 * neighbor;
        data[i] = data[j];
        data[i + 1] = data[j + 1];
        data[i + 2] = data[j + 2];
        known[p] = 1;
        filled++;
      }
    }
    if (!filled) break;
  }
  return { data, width, height };
}

/** Build a full RGBA mip chain from straight-alpha sRGB pixels. Use the same
 * cutoff here and in the material's alphaTest. Intended for standalone cards,
 * not an atlas: an atlas would need independently filtered, padded tiles. */
export function buildCutoutMipmaps(image: RgbaImage, cutoff = FOLIAGE_ALPHA_CUTOFF, preserveCutout = true): MipLevel[] {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1 ||
      image.data.length !== image.width * image.height * 4) throw new RangeError('Expected a nonempty RGBA image');
  if (!(cutoff > 0 && cutoff <= 1)) throw new RangeError('Alpha cutoff must be in (0, 1]');

  let raw = { data: new Uint8Array(image.data), width: image.width, height: image.height };
  const threshold = Math.ceil(255 * cutoff);
  const coverage = countCovered(raw.data, threshold) / (raw.width * raw.height);
  const levels = [finishLevel(raw, 1)];
  while (raw.width > 1 || raw.height > 1) {
    // Always resample the uncorrected alpha, so gain doesn't compound per mip.
    raw = downsample(raw);
    levels.push(finishLevel(raw, preserveCutout ? alphaScale(raw.data, threshold, coverage * raw.width * raw.height) : 1));
  }
  return levels;
}

/** Create once per source image; share the texture and alpha-tested material
 * across all card instances. Source rows start at the top (e.g. ImageData). */
export function createCutoutTexture(image: RgbaImage, cutoff = FOLIAGE_ALPHA_CUTOFF, preserveCutout = true) {
  const levels = buildCutoutMipmaps(image, cutoff, preserveCutout);
  const { data, width, height } = levels[0];
  const texture = Object.assign(new THREE.DataTexture(data, width, height), { mipmaps: levels });
  texture.flipY = true;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}
