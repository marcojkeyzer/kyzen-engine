import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GROVE_PATCH_SPAN, TREE_HEIGHT_GROVE, TREE_HEIGHT_RANDOM, TREE_MIN_HEIGHT, TREE_SITE_SPACING,
  TREE_WIDTH_BASE, TREE_WIDTH_GROVE, TREE_WIDTH_RANDOM, treeRandom } from '../../world/ForestField';
import { bakeTreeCard } from './TreeAssets';

export interface GroveTree {
  tree: THREE.BufferGeometry;
  radius: number;
  heightScale: number;
  widthScale: number;
  weight: number;
}

/** Depth-rasterize an entire stand of the live meshes in one bake. Neighbor
 * copies wrap across the patch edges, so the texture has no cut crown seams. */
export function bakeGrove(trees: readonly GroveTree[], seed: number) {
  const span = GROVE_PATCH_SPAN, half = span * 0.5, cells = span / TREE_SITE_SPACING;
  const total = trees.reduce((sum, tree) => sum + tree.weight, 0);
  const parts: THREE.BufferGeometry[] = [];
  for (let z = 0; z < cells; z++) for (let x = 0; x < cells; x++) {
    const roll = (salt: number) => treeRandom(x, z, seed + salt);
    if (roll(107) > 0.84) continue;
    let target = roll(6101) * total;
    const species = trees.find(({ weight }) => (target -= weight) < 0) ?? trees[trees.length - 1];
    const height = TREE_MIN_HEIGHT + roll(2701) * TREE_HEIGHT_RANDOM + TREE_HEIGHT_GROVE * 0.6;
    const width = height * (TREE_WIDTH_BASE + TREE_WIDTH_GROVE * 0.65 + TREE_WIDTH_RANDOM * roll(889));
    const px = (x + roll(2701)) * TREE_SITE_SPACING - half, pz = (z + roll(3115)) * TREE_SITE_SPACING - half;
    const radius = species.radius * width * species.widthScale;
    const tree = species.tree.clone().scale(width * species.widthScale, height * species.heightScale, width * species.widthScale)
      .rotateY(-height * 38).translate(px, 0, pz);
    parts.push(tree);
    const wrapX = [0], wrapZ = [0];
    if (px - radius < -half) wrapX.push(span);
    if (px + radius > half) wrapX.push(-span);
    if (pz - radius < -half) wrapZ.push(span);
    if (pz + radius > half) wrapZ.push(-span);
    for (const dz of wrapZ) for (const dx of wrapX) {
      if (dx || dz) parts.push(tree.clone().translate(dx, 0, dz));
    }
  }
  const stand = mergeGeometries(parts)!;
  parts.forEach(part => part.dispose());
  const { albedo, normal } = bakeTreeCard(stand, 0, true, span, true);
  stand.dispose();
  const mips = albedo.mipmaps;
  const rgba = mips[mips.length - 1].data;
  const mean = new THREE.Color().setRGB(rgba[0] / 255, rgba[1] / 255, rgba[2] / 255, THREE.SRGBColorSpace);
  return { albedo, normal, mean, coverage: rgba[3] / 255 };
}
