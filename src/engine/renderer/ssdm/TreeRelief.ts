import { Vector4 } from 'three';
import { BIOMES } from '../../settings/Biomes';
import { TREE_SLOTS } from '../../settings/TreeTypes';

export function treeReliefUniforms() {
  return {
    uTreeRelief: { value: Array.from({ length: BIOMES.length * TREE_SLOTS }, () => new Vector4()) },
  };
}

/** Keep the existing three capture attachments. Terrain writes alpha 1 in
 * the biome attachment; trees use an alpha code for bark/leaf, R for the
 * profile, and GB for the root ID. The mask attachment holds the tree normal. */
export const TREE_CAPTURE_GLSL = /* glsl */ `
  bool isTreeCapture(vec4 id){ return id.a > 0.20 && id.a < 0.80; }
  bool isLeafCapture(vec4 id){ return id.a > 0.38; }
  vec2 octSign(vec2 v){ return mix(vec2(-1.0), vec2(1.0), step(vec2(0.0), v)); }
  vec2 encodeTreeNormal(vec3 n){
    n /= dot(abs(n), vec3(1.0));
    vec2 oct = n.z >= 0.0 ? n.xy : (1.0 - abs(n.yx)) * octSign(n.xy);
    return oct * 0.5 + 0.5;
  }
  vec3 decodeTreeNormal(vec2 oct){
    vec2 f = oct * 2.0 - 1.0;
    vec3 n = vec3(f, 1.0 - abs(f.x) - abs(f.y));
    n.xy -= octSign(f) * max(-n.z, 0.0);
    return normalize(n);
  }
`;

/** Use the same mipmapped grain as grass. The tree projections are world
 * anchored; bark compresses the Y axis into long grooves. */
export const TREE_RELIEF_GLSL = /* glsl */ `
  uniform vec4 uTreeRelief[${BIOMES.length * TREE_SLOTS}]; // leaf height, bark height, density, shading

  vec2 treeReliefProject(vec3 point, bool leaf){
    // Both projections include Y so a vertical surface never samples an
    // unchanging horizontal lawn texture along the trunk or foliage.
    if (leaf) return mat3x2(0.78, -0.29, -0.32, 0.70, 0.50, 0.61) * point;
    return vec2(dot(point.xz, vec2(0.81, 0.69)), point.y * 0.20 + dot(point.xz, vec2(-0.36, 0.48)));
  }

  vec2 treeReliefPoint(vec3 relative, float eyeY, bool leaf, float density){
    vec2 xz = surfaceDetailXZ(relative.xz);
    return treeReliefProject(vec3(xz.x, relative.y + eyeY, xz.y), leaf) * density;
  }

  float treeReliefWeight(float cells){ return 1.0 - smoothstep(0.45, 1.35, cells); }
`;