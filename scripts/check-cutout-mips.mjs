import assert from 'node:assert/strict';
import test from 'node:test';
import { LinearMipmapLinearFilter, NoColorSpace, RepeatWrapping, SRGBColorSpace } from 'three';
import { buildCutoutMipmaps, createCutoutTexture } from '../src/engine/renderer/three/CutoutTexture.ts';
import { createSurfaceGrainTexture } from '../src/engine/renderer/three/SurfaceGrainTexture.ts';

const image = (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) });
const covered = (mip, cutoff = 0.5) => mip.data.filter((byte, i) => i % 4 === 3 && byte / 255 >= cutoff).length;

test('preserves resolvable cutout coverage where ordinary mips would lose the leaves', () => {
  const src = image(8, 8);
  // One visible fragment in eight different 2x2 blocks. Each raw mip alpha
  // is at most 0.25, so the ordinary 4x4 mip would fail alpha test everywhere.
  for (let i = 0; i < 8; i++) {
    const x = 2 * (i % 4), y = 2 * Math.floor(i / 4);
    src.data.set([70, 160, 42, 255 - i * 16], 4 * (y * src.width + x));
  }
  const [base, mip] = buildCutoutMipmaps(src);
  assert.equal(covered(base), 8);
  assert.equal(covered(mip), 2);
  assert.equal(mip.data[4 * 15 + 3], 0, 'an empty part of a card must stay transparent');
  assert.equal(src.data[3], 255);
  assert.equal(src.data[7], 0);
  assert.equal(src.data[5], 0, 'RGB bleed must not modify the source');
});

test('uses the material cutoff and leaves the unfiltered alpha intact', () => {
  const src = image(4, 2);
  src.data[3] = 255;
  src.data[7] = 230;
  src.data[11] = 140;
  src.data[15] = 140;
  src.data[19] = 220;
  const mips = buildCutoutMipmaps(src, 0.8);
  assert.equal(covered(mips[0], 0.8), 3);
  assert.equal(covered(mips[1], 0.8), 1);
  assert.equal(mips[0].data[7], 230);
});

test('filters in linear light and ignores the RGB of transparent matte pixels', () => {
  const src = image(2, 2);
  src.data.set([0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0]);
  const [base, smallest] = buildCutoutMipmaps(src);
  assert.deepEqual([...smallest.data], [188, 188, 188, 128]);
  assert.deepEqual([...base.data.subarray(8, 12)], [0, 0, 0, 0]);
  const green = image(2, 2);
  green.data.set([32, 164, 45, 255]);
  assert.deepEqual([...buildCutoutMipmaps(green)[0].data.subarray(4, 8)], [32, 164, 45, 0]);
});

test('supports odd sizes, includes edge texels, and uploads a complete manual chain', () => {
  const src = image(3, 3);
  src.data.set([21, 130, 60, 255], 32);
  const mips = buildCutoutMipmaps(src);
  assert.deepEqual([...mips[1].data], [21, 130, 60, 28]);
  const texture = createCutoutTexture(image(9, 5));
  try {
    assert.deepEqual(texture.mipmaps.map(({ width, height }) => [width, height]), [[9, 5], [4, 2], [2, 1], [1, 1]]);
    assert.equal(texture.generateMipmaps, false);
    assert.equal(texture.minFilter, LinearMipmapLinearFilter);
    assert.equal(texture.colorSpace, SRGBColorSpace);
    assert.ok(texture.mipmaps.every(({ data }) => data.every((byte) => byte === 0)));
  } finally { texture.dispose(); }
});

test('bakes deterministic linear-data terrain grain with mip filtering and neutral mean slopes', () => {
  const texture = createSurfaceGrainTexture();
  const second = createSurfaceGrainTexture();
  try {
    const { data, width, height } = texture.image;
    assert.ok(width > 1 && width === height && (width & (width - 1)) === 0);
    assert.deepEqual(data, second.image.data);
    assert.equal(texture.minFilter, LinearMipmapLinearFilter);
    assert.equal(texture.generateMipmaps, true);
    assert.equal(texture.wrapS, RepeatWrapping);
    assert.equal(texture.wrapT, RepeatWrapping);
    assert.equal(texture.colorSpace, NoColorSpace);
    let dx = 0, dy = 0, min = 255, max = 0;
    for (let i = 0; i < data.length; i += 4) {
      min = Math.min(min, data[i]); max = Math.max(max, data[i]);
      dx += data[i + 1] - 128; dy += data[i + 2] - 128;
    }
    assert.ok(max - min > 200, 'the baked height channel must contain grain, not a flat color');
    assert.ok(Math.abs(dx) / (width * height) < 0.1);
    assert.ok(Math.abs(dy) / (width * height) < 0.1);
  } finally { texture.dispose(); second.dispose(); }
});

test('rejects malformed inputs', () => {
  assert.throws(() => buildCutoutMipmaps(image(0, 3)), RangeError);
  assert.throws(() => buildCutoutMipmaps(image(1, 1), 0), RangeError);
  assert.throws(() => buildCutoutMipmaps(image(1, 1), NaN), RangeError);
});
