import { Vector4 } from 'three';
import { BIOMES } from '../../settings/Biomes';
import { TREE_SLOTS } from '../../settings/TreeTypes';
import { TREE_RELIEF_CELLS, TREE_RELIEF_SLOPE_SCALE, TREE_RELIEF_TEXELS_PER_CELL } from '../three/TreeReliefTextures';

export const TREE_RELIEF_COUNT = BIOMES.length * TREE_SLOTS;
export const BUSH_RELIEF_BASE = TREE_RELIEF_COUNT;

export function treeReliefUniforms() {
  return {
    uTreeRelief: { value: Array.from({ length: TREE_RELIEF_COUNT }, () => new Vector4()) },
    uBushRelief: { value: BIOMES.map(() => new Vector4()) },
  };
}

/** Keep the existing three capture attachments. Terrain writes alpha 1 in
 * the biome attachment; trees use an alpha code for bark/leaf, R for the
 * profile, and GB for the root ID. The mask stores the normal (RG) and
 * scalar wind displacement (BA) so SSDM can recover the rest position. */
export const TREE_CAPTURE_GLSL = /* glsl */ `
  bool isTreeCapture(vec4 id){ return id.a > 0.20 && id.a < 0.80; }
  bool isLeafCapture(vec4 id){ return id.a > 0.38; }
  // Trees bend in their biome's wind direction; one 16-bit distance is
  // enough to encode up to 16 m of bend with submillimetre precision.
  vec2 encodeTreeBend(float meters){
    uint bits = uint(round(clamp(meters / 16.0, 0.0, 1.0) * 65535.0));
    return vec2(float(bits & 255u), float(bits >> 8u)) / 255.0;
  }
  float decodeTreeBend(vec2 bytes){
    return dot(round(bytes * 255.0), vec2(1.0, 256.0)) * (16.0 / 65535.0);
  }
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

/** Share a world-aligned, mipmapped material between geometric relief and
 * finer per-pixel tint/lighting. Bark compresses Y into long grooves. */
export const TREE_RELIEF_GLSL = /* glsl */ `
  uniform vec4 uTreeRelief[${TREE_RELIEF_COUNT}]; // leaf height, bark height, density, shading
  uniform vec4 uBushRelief[${BIOMES.length}]; // leaf height, unused, density, shading
  uniform sampler2D uBarkReliefTexture, uLeafReliefTexture, uLeafReliefTexture2, uLeafReliefTexture3;

  vec4 captureReliefProfile(vec4 capture){
    int tag = int(round(capture.r * 255.0));
    return tag >= ${BUSH_RELIEF_BASE} ? uBushRelief[tag - ${BUSH_RELIEF_BASE}] : uTreeRelief[tag];
  }
  int captureReliefBiome(vec4 capture){
    int tag = int(round(capture.r * 255.0));
    return tag >= ${BUSH_RELIEF_BASE} ? tag - ${BUSH_RELIEF_BASE} : tag / ${TREE_SLOTS};
  }
  bool captureIsBush(vec4 capture){ return int(round(capture.r * 255.0)) >= ${BUSH_RELIEF_BASE}; }

  mat3x2 treeReliefProjection(bool leaf){
    // Both projections include Y so a vertical surface never samples an
    // unchanging horizontal lawn texture along the trunk or foliage.
    return leaf ? mat3x2(0.78, -0.29, -0.32, 0.70, 0.50, 0.61)
                : mat3x2(0.81, -0.36, 0.0, 0.20, 0.69, 0.48);
  }

  vec2 treeReliefProject(vec3 point, bool leaf){ return treeReliefProjection(leaf) * point; }

  vec4 treeReliefSample(vec2 point, float footprint, bool leaf){
    vec2 uv = point / ${TREE_RELIEF_CELLS}.0;
    float mip = log2(max(1.0, footprint * ${TREE_RELIEF_TEXELS_PER_CELL}.0));
    if (!leaf) return textureLod(uBarkReliefTexture, uv, mip);
    // Three leaf species stack in the same crown. Different scales and
    // offsets break the single-stamp look and give every direction its own
    // leaf silhouette.
    vec4 a = textureLod(uLeafReliefTexture, uv, mip);
    vec4 b = textureLod(uLeafReliefTexture2, point / ${TREE_RELIEF_CELLS}.0 * 1.37 + vec2(0.19, 0.41), mip * 1.08);
    vec4 c = textureLod(uLeafReliefTexture3, point / ${TREE_RELIEF_CELLS}.0 * 1.83 - vec2(0.29, 0.17), mip * 1.16);
    float wa = a.r + 0.001, wb = b.r + 0.001, wc = c.r + 0.001;
    return (a * wa + b * wb + c * wc) / (wa + wb + wc);
  }

  // Height keeps a sharper mip than colour: averaging the leaf field away
  // shortens extrusions at exactly the distance where the crown needs a
  // broken silhouette. The three stacked species contribute their own max.
  float treeReliefHeight(vec2 point, float footprint, bool leaf){
    vec2 uv = point / ${TREE_RELIEF_CELLS}.0;
    float mip = min(1.5, log2(max(1.0, footprint * ${TREE_RELIEF_TEXELS_PER_CELL}.0)));
    if (!leaf) return textureLod(uBarkReliefTexture, uv, mip).r;
    float a = textureLod(uLeafReliefTexture, uv, mip).r;
    float b = textureLod(uLeafReliefTexture2, uv * 1.37 + vec2(0.19, 0.41), mip * 1.08).r;
    float c = textureLod(uLeafReliefTexture3, uv * 1.83 - vec2(0.29, 0.17), mip * 1.16).r;
    return max(a, max(b, c));
  }

  // Two-layer sampler for screen-space tree shading. Geometry relief keeps
  // the full three-layer stack for silhouette; leaf tint only needs enough
  // variation to avoid a repeating stamp and is a much hotter path.
  vec4 treeReliefMaterialLite(vec2 point, float footprint, bool leaf){
    vec2 uv = point / ${TREE_RELIEF_CELLS}.0;
    float mip = log2(max(1.0, footprint * ${TREE_RELIEF_TEXELS_PER_CELL}.0));
    if (!leaf) return textureLod(uBarkReliefTexture, uv, mip);
    vec4 a = textureLod(uLeafReliefTexture, uv, mip);
    vec4 b = textureLod(uLeafReliefTexture2, uv * 1.37 + vec2(0.19, 0.41), mip * 1.08);
    return mix(a, b, 0.34);
  }

  // Switch to wider motifs before individual veins and cracks average to a
  // flat color. The positions of both bands are fixed in the rest surface.
  vec4 treeReliefMaterial(vec2 point, float footprint, bool leaf){
    float lod = clamp(0.5 * log2(max(1.0, footprint * 4.0)), 0.0, 3.0);
    float scale = exp2(-2.0 * floor(lod));
    vec4 grain = treeReliefSample(point * scale, footprint * scale, leaf);
    float blend = smoothstep(0.20, 0.95, fract(lod));
    if (blend > 0.0) grain = mix(grain, treeReliefSample(point * (scale * 0.25), footprint * (scale * 0.25), leaf), blend);
    return grain;
  }

  vec3 treeReliefSlope(vec4 grain, bool leaf){
    vec2 slope = (grain.ba * 255.0 - 128.0) * (${TREE_RELIEF_SLOPE_SCALE} / 127.0);
    return transpose(treeReliefProjection(leaf)) * slope;
  }

  vec2 treeReliefPoint(vec3 relative, float eyeY, bool leaf, float density){
    vec2 xz = surfaceDetailXZ(relative.xz);
    return treeReliefProject(vec3(xz.x, relative.y + eyeY, xz.y), leaf) * density;
  }

  float treeReliefWeight(float cells){ return 1.0 - smoothstep(1.20, 3.00, cells); }
`;