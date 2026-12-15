import * as THREE from 'three';
import { BIOMES, biomeSettingKey } from '../../settings/Biomes';
import { TREE_SLOTS } from '../../settings/TreeTypes';
import { DEFAULT_FOG_DENSITY, type Settings } from '../../settings/Settings';
import { MAX_HORIZON_KM, TERRAIN_RADIUS, terrainFogRange, terrainReliefRange, usesTerrainProxy, type Terrain } from '../../world/Terrain';
import { HAZE_GLSL, SKY_GLSL } from '../AtmosphereGLSL';
import { setSurfaceDetailPhase, SURFACE_DETAIL_GLSL } from '../SurfaceDetail';
import { SURFACE_GRAIN_GLSL } from '../three/SurfaceGrainTexture';
import { createTreeReliefTextures } from '../three/TreeReliefTextures';
import { createLitterTexture } from '../three/LitterTextures';
import { LITTER_RELIEF_GLSL } from './LitterRelief';
import type { Forest } from '../three/Forest';
import type { GroundScatter } from '../three/GroundScatter';
import { TREE_CAPTURE_GLSL, TREE_RELIEF_COUNT, TREE_RELIEF_GLSL, treeReliefUniforms } from './TreeRelief';
import { fogUniforms, updateFogUniforms } from '../FogSettings';
import { RELIEF_APPEARANCE_GLSL } from './ReliefAppearance';
import { SAND_RELIEF_GLSL, sandReliefProfile } from './SandRelief';
import { VIEW_WIND_SAMPLE_GLSL, ViewWindPass } from '../ViewWindPass';
import { BLOSSOM_GLSL, MEADOW_GLSL, MEADOW_SPECIES } from './MeadowField';
import { WIND_GLSL } from './WindField';
import { CONTACT_GLSL, ContactTrail } from './ContactTrail';

/** SSDM (D3): capture terrain RGB + material IDs + depth, blit RGB/depth,
 * then depth-test a displaced, world-anchored screen grid over the result. */
const BLIT_VERTEX_GLSL = /* glsl */ `
  void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const BLIT_FRAGMENT_GLSL = /* glsl */ `
  uniform sampler2D uColor;
  uniform highp sampler2D uDepth;
  uniform float uLogDepthRange;
  uniform sampler2D uMiddleColor, uDistantColor;
  uniform highp sampler2D uMiddleDepth, uDistantDepth;
  uniform bool uHasDistantLayer;
  uniform vec3 uDistantRangeZ;
  out vec4 fragColor;

  void overlayLayer(sampler2D layerColor, highp sampler2D layerDepth, vec2 uv,
                    vec2 transition, inout vec3 color, inout float z){
    if (z < transition.x) return;
    float nextZ = textureLod(layerDepth, uv, 0.0).r;
    vec4 next = textureLod(layerColor, uv, 0.0);
    if (z >= 1.0) {
      color = color * (1.0 - next.a) + next.rgb;
      if (next.a > 0.5) z = nextZ;
    } else if (nextZ < 1.0 && abs(nextZ - z) * uLogDepthRange < 0.14) {
      float blend = smoothstep(transition.x, transition.y, z);
      color = color * (1.0 - blend * next.a) + next.rgb * blend;
    }
  }

  void main(){
    ivec2 px = ivec2(gl_FragCoord.xy);
    float z = texelFetch(uDepth, px, 0).r;
    vec3 color = texelFetch(uColor, px, 0).rgb;
    if (uHasDistantLayer && z >= uDistantRangeZ.x) {
      vec2 uv = gl_FragCoord.xy / vec2(textureSize(uColor, 0));
      overlayLayer(uMiddleColor, uMiddleDepth, uv, uDistantRangeZ.xy, color, z);
      overlayLayer(uDistantColor, uDistantDepth, uv, uDistantRangeZ.yz, color, z);
    }
    gl_FragDepth = z;
    fragColor = linearToOutputTexel(vec4(color, 1.0));
  }
`;

// Resolve a capture into a separate target before sampling it in SSDM.
// Preserve zero coverage for empty pixels so lower-resolution edges composite correctly.
const COPY_FRAGMENT_GLSL = /* glsl */ `
  uniform sampler2D uColor;
  uniform highp sampler2D uDepth;
  out vec4 fragColor;
  void main(){
    ivec2 px = ivec2(gl_FragCoord.xy);
    gl_FragDepth = texelFetch(uDepth, px, 0).r;
    fragColor = texelFetch(uColor, px, 0);
  }
`;

const DEPTH_GLSL = /* glsl */ `
  uniform highp sampler2D uDepth;
  uniform float uLogDepthRange;
  // Inverse of Three's perspective logdepthbuf_fragment: z = log2(1+w)/range.
  float eyeDepth(float z){ return exp2(z * uLogDepthRange) - 1.0; }
`;

const NOISE_GLSL = /* glsl */ `
  ${SURFACE_DETAIL_GLSL}
  float hash(vec2 p){ return detailHash(p); }
  float noise(vec2 p){ return detailNoiseField(p).x; }
`;

const BIOME_CAPTURE_GLSL = /* glsl */ `
  uniform sampler2D uBiomeIds;
  uniform bool uBiomesEnabled;
  #ifdef SSDM_TREES
    const bool treeCaptureEnabled = true;
  #else
    const bool treeCaptureEnabled = false;
  #endif
  uniform int uFallbackBiome;
  uniform float uGrassDensity[${BIOMES.length}];
  int capturedBiome(float value){ return int(round(value * 255.0)); }
`;

const VERTEX_GLSL = /* glsl */ `
  uniform sampler2D uMasks;
  uniform mat4 uProjection;
  uniform mat4 uInvProjection;
  uniform mat4 uCameraWorld;
  uniform int uGuardPixels;
  uniform vec2 uGridNdcStep;
  uniform vec4 uTreeWind[${BIOMES.length}];
  uniform vec4 uBushWind[${BIOMES.length}];
  uniform float uGlobalRelief, uSsdmRange, uSsdmCutoffDepth;
  uniform float uDistantWind[${BIOMES.length}];
  // Rows are biomes; each row holds grass, fescue, tall grass, wildflowers.
  uniform vec4 uPlantAmount[${BIOMES.length}], uPlantHeight[${BIOMES.length}], uPlantVariation[${BIOMES.length}];
  uniform float uMushroomAmount[${BIOMES.length}], uMushroomHeight[${BIOMES.length}], uMushroomVariation[${BIOMES.length}];
  uniform vec4 uFoliageStiffness[${BIOMES.length}];
  uniform vec4 uPlantContact[${BIOMES.length}], uPlantRebound[${BIOMES.length}];
  uniform vec2 uSurfaceContact[${BIOMES.length}], uSurfaceRebound[${BIOMES.length}]; // snow, dirt
  uniform vec4 uLayerHeight[${BIOMES.length}];
  uniform vec4 uLayerDensity[${BIOMES.length}];
  varying vec2 vUv;
  varying vec3 vBaseN;
  varying vec3 vDisplacedRel;
  varying vec4 vMaterial;
  varying vec2 vSand;
  varying vec2 vBiome;
  varying vec3 vMeadowType;
  varying vec3 vBlossom; // xy: local petal coordinate; z: seed/palette
  varying vec4 vMushroom; // xy: local cap coordinate; z: seed; w: coverage
  varying float vWindSheen;
  varying float vHeight;
  varying float vGrassTip;
  varying float vEyeDepth;
  varying float vHasSurface;
  varying vec4 vTreeKey, vTreeKeySq;
  varying vec4 vLitter;
  #include <common>
  #include <logdepthbuf_pars_vertex>

  ${DEPTH_GLSL}
  ${NOISE_GLSL}
  ${LITTER_RELIEF_GLSL}
  ${WIND_GLSL}
  ${VIEW_WIND_SAMPLE_GLSL}
  ${CONTACT_GLSL}
  ${MEADOW_GLSL}
  ${BIOME_CAPTURE_GLSL}
  ${SURFACE_GRAIN_GLSL}
  ${TREE_CAPTURE_GLSL}
  ${TREE_RELIEF_GLSL}
  ${RELIEF_APPEARANCE_GLSL}
  ${SAND_RELIEF_GLSL}

  vec3 ray(vec2 uv){
    vec3 p = (uInvProjection * vec4(uv * 2.0 - 1.0, 1.0, 1.0)).xyz;
    return p / -p.z;
  }

  float depthAt(ivec2 px){ return texelFetch(uDepth, px, 0).r; }

  bool sameSurface(float a, float b){
    // Compare ratios of eye depths. Don't reconstruct normals across layers.
    return b < 1.0 && abs(b - a) * uLogDepthRange < 0.23;
  }

  ivec2 findRidge(ivec2 sky, ivec2 limit){
    const ivec2 dirs[4] = ivec2[4](ivec2(0, -1), ivec2(0, 1), ivec2(-1, 0), ivec2(1, 0));
    ivec2 best = sky;
    int nearest = uGuardPixels + 1;
    for (int i = 0; i < 4; i++) {
      ivec2 dir = dirs[i];
      int hi = nearest - 1;
      if (hi == 0 || depthAt(clamp(sky + dir * hi, ivec2(0), limit)) >= uSsdmCutoffDepth) continue;
      int lo = 0;
      while (hi - lo > 1) {
        int mid = (lo + hi) / 2;
        if (depthAt(clamp(sky + dir * mid, ivec2(0), limit)) < uSsdmCutoffDepth) hi = mid;
        else lo = mid;
      }
      nearest = hi;
      best = clamp(sky + dir * hi, ivec2(0), limit);
    }
    return best;
  }

  bool sameTreeSurface(ivec2 px, vec4 id, float depth){
    if (!all(equal(texelFetch(uBiomeIds, px, 0), id))) return false;
    float next = eyeDepth(depthAt(px));
    return abs(next - depth) < 0.075 * depth + 0.03;
  }

  vec3 viewPosition(ivec2 px, vec2 texel, float z){
    return ray((vec2(px) + 0.5) * texel) * eyeDepth(z);
  }

  void skipRelief(vec2 sampleUv){
    vHasSurface = 0.0;
    vUv = sampleUv;
    vBaseN = vec3(0.0, 1.0, 0.0);
    vDisplacedRel = vec3(0.0);
    vMaterial = vec4(0.0);
    vHeight = 0.0;
    vGrassTip = 0.0;
    vEyeDepth = 0.0;
    // Keep the screen XY next to its neighbors, but clip whole triangles
    // whose vertices all reject relief instead of rasterizing and discarding.
    gl_Position = vec4(sampleUv * 2.0 - 1.0, 2.0, 1.0);
    #include <logdepthbuf_vertex>
  }

  void main(){
    vBiome = vec2(0.0);
    vSand = vec2(0.0);
    vLitter = vec4(0.0);
    vMeadowType = vec3(0.0);
    vBlossom = vec3(0.0);
    vMushroom = vec4(0.0);
    vWindSheen = 0.0;
    vTreeKey = vTreeKeySq = vLitter = vMushroom = vec4(0.0);
    ivec2 size = textureSize(uDepth, 0), last = size - 1;
    vec2 texel = 1.0 / vec2(size);
    ivec2 px = min(ivec2(uv * vec2(size)), last);
    ivec2 original = px;
    float z = depthAt(px);
    if (z >= 1.0) {
      // Collapse the last grid cell onto a real edge sample before lifting
      // it. Never connect terrain relief to a fake point on the far plane.
      px = findRidge(px, last);
      if (all(equal(px, original))) {
        skipRelief(uv);
        return;
      }
      z = depthAt(px);
    }
    bool ridgeProxy = any(notEqual(px, original));
    vec2 center = (vec2(px) + 0.5) * texel;
    // The capture records texel centers. For a proxy, approach the edge of
    // that texel toward the sky, without crossing into an invalid sample.
    vec2 anchor = ridgeProxy ? center + 0.45 * sign(vec2(original - px)) * texel : uv;
    // Reject in captured depth space before reconstructing position, sampling
    // material, or running wind. The opaque blit still draws these surfaces.
    if (z >= uSsdmCutoffDepth) {
      skipRelief(anchor);
      return;
    }
    float depth = eyeDepth(z);
    vec3 gridRay = ray(anchor);
    vec3 up = vec3(0.0, 1.0, 0.0);
    mat3 cameraRotation = mat3(uCameraWorld);
    vec3 base = gridRay * depth;
    float radialDepth = length(base);
    float rangeFade = ssdmRangeWeight(radialDepth, uSsdmRange);
    if (rangeFade <= 0.0) {
      skipRelief(anchor);
      return;
    }
    vec3 displacedRel = cameraRotation * base;
    vec3 N = up;
    float h = 0.0;
    float heightBoost = 0.0;
    vec3 contactRoot = displacedRel;
    vGrassTip = 0.0;
    vMaterial = texelFetch(uMasks, px, 0);
    vec4 capture = (treeCaptureEnabled || uBiomesEnabled) ? texelFetch(uBiomeIds, px, 0) : vec4(0.0);
    if (treeCaptureEnabled && isTreeCapture(capture)) {
      // Tree silhouettes are already drawn by the opaque blit. Only lift
      // connected patches of the same tree/material so the grid can't bridge
      // air gaps or write bark relief on a neighboring leaf.
      vTreeKey = capture;
      vTreeKeySq = capture * capture;
      vHasSurface = 1.0;
      vUv = anchor;
      vBaseN = decodeTreeNormal(vMaterial.rg);
      vHeight = 0.0;
      vEyeDepth = depth;
      bool leaf = isLeafCapture(capture);
      int tag = capturedBiome(capture.r);
      bool bush = tag >= ${TREE_RELIEF_COUNT};
      int biome = bush ? tag - ${TREE_RELIEF_COUNT} : tag / ${TREE_SLOTS};
      vec2 bend = (bush ? uBushWind[biome].xy : uTreeWind[biome].xy) * decodeTreeBend(vMaterial.ba);
      vec3 bendOffset = vec3(bend.x, 0.0, bend.y);
      vec4 profile = bush ? uBushRelief[biome] : uTreeRelief[tag];
      float height = leaf ? profile.x : profile.y;
      vec2 cell = depth * uGridNdcStep / vec2(uProjection[0][0], uProjection[1][1]);
      float footprint = max(cell.x, cell.y) * profile.z;
      float weight = treeReliefWeight(footprint);
      if (!ridgeProxy && height > 0.002 && weight > 0.0) {
        vec3 viewN = transpose(cameraRotation) * vBaseN;
        float incidence = abs(dot(normalize(gridRay), viewN));
        footprint /= max(0.35, incidence);
        weight = treeReliefWeight(footprint);
        bool neighborsMatch =
            sameTreeSurface(max(px - ivec2(1,0), ivec2(0)), capture, depth) &&
            sameTreeSurface(min(px + ivec2(1,0), last), capture, depth) &&
            sameTreeSurface(max(px - ivec2(0,1), ivec2(0)), capture, depth) &&
            sameTreeSurface(min(px + ivec2(0,1), last), capture, depth);
        // Leaves are allowed to cross the captured silhouette. Their fragment
        // pass rejects a destination that belongs to another tree, but permits
        // sky/ground so long leaf extrusions can become new silhouette.
        if (weight > 0.0 && (leaf || neighborsMatch)) {
          float plane = dot(viewN, gridRay);
          if (abs(plane) > 0.01) {
            float planeDepth = depth * dot(viewN, ray(center)) / plane;
            base = gridRay * clamp(planeDepth, depth * 0.95, depth * 1.05);
            displacedRel = cameraRotation * base;
          }
          vec2 point = treeReliefPoint(displacedRel - bendOffset, uCameraWorld[3].y, leaf, profile.z);
          float shape = treeReliefHeight(point, footprint, leaf);
          vHeight = height * shape * weight * rangeFade;
          // Leaves grow outward from the low-poly core in every direction.
          // The captured normal already follows the crown, so the same leaf
          // field can break the silhouette on top, sides and underside.
          vec3 leafLift = normalize(vBaseN);
          displacedRel += leafLift * vHeight;
        }
      }
      vDisplacedRel = displacedRel;
      gl_Position = uProjection * vec4(transpose(cameraRotation) * displacedRel, 1.0);
      #include <logdepthbuf_vertex>
      return;
    }
    int biome = uBiomesEnabled ? capturedBiome(capture.r) : uFallbackBiome;
    int sand = sandKind(vMaterial);
    if (sand > 0) {
      vMaterial = vec4(0.0);
      vSand[sand - 1] = 1.0;
    }
    vec4 heights = vMaterial * uLayerHeight[biome];
    vec2 sediment = sand > 0 ? sandProfile(sand) : vec2(0.0);
    vBiome = vec2(float(biome), float(biome * biome));
    bool plants = vMaterial.x > 0.5 && uPlantAmount[biome].x > 0.0;
    bool litterCandidate = (vMaterial.x > 0.5 || vMaterial.w > 0.5) && uLitterAmount[biome].x > 0.0;
    if (litterCandidate || sediment.x > 0.002 || dot(heights, vec4(1.0)) > 0.002 || (plants && (uMeadowEnabled || uPlantHeight[biome].x > 0.002))) {
      ivec2 l = max(px - ivec2(1, 0), ivec2(0)), r = min(px + ivec2(1, 0), last);
      ivec2 d = max(px - ivec2(0, 1), ivec2(0)), u = min(px + ivec2(0, 1), last);
      float zl = depthAt(l), zr = depthAt(r), zd = depthAt(d), zu = depthAt(u);
      // Use one-sided differences at the ridge rather than zeroing height.
      if (!sameSurface(z, zl)) { l = px; zl = z; }
      if (!sameSurface(z, zr)) { r = px; zr = z; }
      if (!sameSurface(z, zd)) { d = px; zd = z; }
      if (!sameSurface(z, zu)) { u = px; zu = z; }
      vec3 dx = viewPosition(r, texel, zr) - viewPosition(l, texel, zl);
      vec3 dy = viewPosition(u, texel, zu) - viewPosition(d, texel, zd);
      vec3 crossN = cross(dx, dy);
      if (dot(crossN, crossN) > 1e-20) {
        vec3 viewN = normalize(crossN);
        N = cameraRotation * viewN;
        N *= N.y < 0.0 ? -1.0 : 1.0;
        // Intersect the grid ray with the local plane through the sampled
        // texel center instead of assigning depth to a mismatched ray.
        float facing = dot(viewN, gridRay);
        if (abs(facing) > 0.02) {
          float planeDepth = depth * dot(viewN, ray(center)) / facing;
          float nearest = eyeDepth(min(z, min(min(zl, zr), min(zd, zu))));
          float farthest = eyeDepth(max(z, max(max(zl, zr), max(zd, zu))));
          base = gridRay * clamp(planeDepth, nearest, farthest);
        }
      }
      displacedRel = contactRoot = cameraRotation * base;
      vec2 relativeXZ = displacedRel.xz;
      vec2 xz = surfaceDetailXZ(relativeXZ);
      float rootY = displacedRel.y;
      float eyeDistance = length(displacedRel);
      // Start gently after the close-up zone and approach the full boost
      // continuously. No fixed distance at which the increase stops.
      float beyondNear = max(0.0, eyeDistance - 32.0);
      float ramp = beyondNear / (beyondNear + 128.0);
      float gain = 0.14 * uGlobalRelief;
      // World width of a grid cell on a plane at this view depth. Don't
      // point-sample individual stalks when a cell spans several of them.
      // Using the projected size rather than distance preserves zoomed detail.
      vec2 extent = -base.z * uGridNdcStep / vec2(uProjection[0][0], uProjection[1][1]);
      float cellWidth = max(extent.x, extent.y);
      float detail = 1.0 - smoothstep(0.50, 1.30, cellWidth);
      LitterSample litter = litterAt(xz, vMaterial, biome, cellWidth, N.y);
      bool litterHere = litter.mask > 0.0;
      if (litterHere) {
        // Litter replaces the terrain/grass relief at this point rather than
        // stacking on top of it. One screen-grid cell has one surface.
        heights = vec4(0.0);
        plants = false;
      }
      if (plants) {
        vec4 plantHeight = uPlantHeight[biome];
        vec4 amount = uPlantAmount[biome];
        vec3 lift = normalize(mix(N, up, 0.75));
        float bladeHeight = 0.0, blade = 0.5;
        vec2 lateral = vec2(0.0);
        int species = 0;
        if (detail > 0.0) {
          float roots = mix(noise(xz * 3.5), noise(xz * 9.0), 0.28);
          float tuft = mix(0.22, 1.0, smoothstep(0.28, 0.76, roots));
          vec2 grain = mat2(0.8, -0.6, 0.6, 0.8) * xz;
          blade = noise(grain * vec2(1.0, 0.32) * uGrassDensity[biome]);
          vGrassTip = tuft * mix(0.64, 1.0, blade * blade);
          float tuftHeight = 1.0 + uPlantVariation[biome].x * (2.0 * noise(xz * 1.6 + vec2(12.0, 43.0)) - 1.0);
          bladeHeight = plantHeight.x * tuftHeight * vGrassTip;
          lateral = vec2(0.23, roots - 0.5) * bladeHeight;
          if (uMeadowEnabled) {
            MeadowSample meadow = meadowAt(xz, bladeHeight, amount, plantHeight, uPlantVariation[biome],
              uMushroomAmount[biome], uMushroomHeight[biome], uMushroomVariation[biome]);
            if (meadow.kind >= 0) {
              if (meadow.kind == 3) {
                vMushroom = vec4(meadow.local, meadow.seed, detail);
                species = 0; // mushrooms share the grass stiffness/contact path
              } else {
                vMeadowType[meadow.kind] = detail;
                vBlossom = vec3(meadow.local, meadow.seed);
                species = meadow.kind + 1;
              }
              vGrassTip = meadow.tip;
              bladeHeight = meadow.height;
              lateral = meadow.lateral;
              blade = meadow.seed;
              lift = normalize(mix(N, up, mix(0.75, 0.93, detail)));
            }
          }
        }
        if (detail < 1.0) {
          // Keep a broad canopy, including a share of the taller species,
          // rather than stretching isolated random samples into spikes.
          float canopy = 0.48 * plantHeight.x + dot(amount.yzw * max(plantHeight.yzw - plantHeight.xxx * 0.48, 0.0), vec3(0.13, 0.19, 0.10));
          float broad = (1.0 - smoothstep(0.2, 0.75, cellWidth * 0.035));
          if (broad > 0.0) canopy *= 1.0 + 0.24 * (noise(xz * 0.035) - 0.5) * broad;
          bladeHeight = mix(canopy, bladeHeight, detail);
          blade = mix(0.5, blade, detail);
          vGrassTip = mix(0.48, vGrassTip, detail);
          lateral *= detail;
        }
        float contact = uPlantContact[biome][species];
        if (contact > 0.0) {
          float press = contact * contactPressure(relativeXZ, uPlantRebound[biome][species]);
          bladeHeight *= 1.0 - 0.94 * press;
          lateral *= 1.0 - 0.55 * press;
        }
        displacedRel += lift * bladeHeight + vec3(lateral.x, 0.0, lateral.y);
        int windBiome = viewWindBiome();
        if (uWind[windBiome].x > 0.0) {
          float windWeight = smoothstep(32.0, 200.0, eyeDistance);
          displacedRel += grassWind(xz, N, lift, bladeHeight, vGrassTip, blade,
            uFoliageStiffness[biome][species], uDistantWind[windBiome] * windWeight, windBiome, vWindSheen);
        }
        gain = 0.24 * uGlobalRelief;
        h = bladeHeight;
      } else if (heights.y > 0.002) {
        vec2 q = xz * uLayerDensity[biome].y;
        float drift = detail > 0.0 ? mix(noise(q * vec2(0.35, 1.0)), noise(q * 2.6), 0.22) : 0.5;
        float powder = heights.y * mix(0.64, mix(0.28, 1.0, drift), detail);
        float contact = uSurfaceContact[biome].x;
        if (contact > 0.0) powder *= 1.0 - 0.94 * contact * contactPressure(relativeXZ, uSurfaceRebound[biome].x);
        displacedRel += powder * normalize(mix(N, up, 0.68));
        h += powder;
      } else if (heights.z > 0.002) {
        vec2 q = xz * uLayerDensity[biome].z;
        float textureHeight = 0.59;
        if (detail > 0.0) {
          float fracture = abs(2.0 * noise(q * vec2(0.42, 1.3) + 0.30 * noise(q * 0.55)) - 1.0);
          textureHeight = 0.18 + 0.69 * smoothstep(0.08, 0.50, fracture) + 0.13 * noise(q * 2.7);
        }
        float shelf = heights.z * mix(0.59, textureHeight, detail);
        displacedRel += shelf * N;
        h += shelf;
      } else if (sand > 0) {
        h = sediment.x * sandField(xz, sand, sediment.y, cellWidth).x;
        displacedRel += h * N;
        gain = 0.0; // short sediment ripples should not inflate at distance
      } else if (heights.w > 0.002) {
        vec2 q = xz * uLayerDensity[biome].w;
        float textureHeight = detail > 0.0 ? 0.15 + 0.72 * pow(noise(q), 3.0) + 0.13 * noise(q * 3.3) : 0.33;
        float aggregate = heights.w * mix(0.33, textureHeight, detail);
        float contact = uSurfaceContact[biome].y;
        if (contact > 0.0) aggregate *= 1.0 - 0.94 * contact * contactPressure(relativeXZ, uSurfaceRebound[biome].y);
        displacedRel += aggregate * normalize(mix(N, up, 0.48));
        h += aggregate;
      }
      if (litterHere) {
        float litterLift = litter.height * litter.mask;
        displacedRel += N * litterLift;
        h += litterLift;
        vLitter = vec4(litter.type, litter.tint, litter.height, litter.mask);
      }
      heightBoost = (displacedRel.y - rootY) * gain * ramp * ramp;
    }

    vHasSurface = 1.0;
    vUv = anchor;
    vBaseN = N;
    vHeight = h * rangeFade;
    vLitter.z *= rangeFade;
    vLitter.a *= rangeFade;
    vMeadowType *= rangeFade;
    vMushroom.w *= rangeFade;
    displacedRel = mix(contactRoot, displacedRel, rangeFade);
    heightBoost *= rangeFade;
    vEyeDepth = -base.z;
    // Stretch the silhouette and depth only. Shade the original relief so
    // the height slider doesn't steepen the lighting normal or darken it.
    vDisplacedRel = displacedRel;
    vec3 projectedRel = displacedRel + vec3(0.0, heightBoost, 0.0);
    gl_Position = uProjection * vec4(transpose(cameraRotation) * projectedRel, 1.0);
    #include <logdepthbuf_vertex>
  }
`;

const FRAGMENT_GLSL = /* glsl */ `
  uniform sampler2D uColor;
  uniform sampler2D uMasks;
  uniform vec4 uLayerHeight[${BIOMES.length}];
  uniform vec4 uLayerDensity[${BIOMES.length}];
  uniform vec3 uStaticContrast[${BIOMES.length}];
  uniform vec3 uMushroomCapColor[${BIOMES.length}], uMushroomStemColor[${BIOMES.length}];
  uniform mat4 uCameraWorld;
  uniform vec3 uLightDir;
  varying vec2 vUv;
  varying vec3 vBaseN;
  varying vec3 vDisplacedRel;
  varying vec4 vMaterial;
  varying vec2 vSand;
  varying vec2 vBiome;
  varying vec3 vMeadowType;
  varying vec3 vBlossom;
  varying vec4 vMushroom;
  varying float vWindSheen;
  varying float vHeight;
  varying float vGrassTip;
  varying float vEyeDepth;
  varying float vHasSurface;
  varying vec4 vTreeKey, vTreeKeySq;
  varying vec4 vLitter;
  out vec4 fragColor;
  #include <logdepthbuf_pars_fragment>

  ${DEPTH_GLSL}
  ${SURFACE_DETAIL_GLSL}
  ${SURFACE_GRAIN_GLSL}
  ${HAZE_GLSL}
  ${SKY_GLSL}
  ${BLOSSOM_GLSL}
  ${BIOME_CAPTURE_GLSL}
  ${TREE_CAPTURE_GLSL}
  ${TREE_RELIEF_GLSL}
  ${LITTER_RELIEF_GLSL}
  ${RELIEF_APPEARANCE_GLSL}
  ${SAND_RELIEF_GLSL}

  vec3 capturedColor(vec2 uv){
    ivec2 size = textureSize(uColor, 0);
    return texelFetch(uColor, clamp(ivec2(uv * vec2(size)), ivec2(0), size - 1), 0).rgb;
  }

  float filteredGrain(vec2 point, vec2 dx, vec2 dy){
    float cells = max(length(dx), length(dy));
    float weight = 1.0 - smoothstep(0.2, 0.75, cells);
    return weight > 0.0 ? (mipSurfaceGrain(point, cells).x - 0.5) * weight : 0.0;
  }

  void main(){
    // Take derivatives in uniform control flow, before any fragment discards.
    vec3 dpdx = dFdx(vDisplacedRel), dpdy = dFdy(vDisplacedRel);
    vec2 petalDx = dFdx(vBlossom.xy), petalDy = dFdy(vBlossom.xy);
    if (vHeight < 0.002 || vHasSurface < 0.995) discard;
    float sourceZ = texture(uDepth, vUv).r;
    if (sourceZ >= 1.0) discard;
    float sourceDepth = eyeDepth(sourceZ);
    vec4 source = (treeCaptureEnabled || uBiomesEnabled) ? texture(uBiomeIds, vUv) : vec4(0.0);
    if (treeCaptureEnabled && vTreeKey.a > 0.0) {
      bool leaf = isLeafCapture(source);
      // Ignore the leaf/bark alpha code when matching. A leaf is allowed to
      // cover a branch or trunk of the same tree, otherwise the branch shows
      // through the extruded crown as an alpha hole.
      vec3 keyDelta = leaf ? vTreeKey.xyz - source.xyz : vTreeKey.xyz - source.xyz;
      vec4 difference = vTreeKeySq - source * (2.0 * vTreeKey - source);
      bool keyMismatch = leaf ? any(greaterThan(abs(keyDelta), vec3(0.001)))
        : any(greaterThan(difference, vec4(0.000003)));
      // Extruded leaves and the captured canopy move toward/away from the
      // camera by up to the relief height. Keep the source-depth validation
      // generous enough that these connected leaf triangles are not mistaken
      // for a different surface (which shows up as transparent crown holes).
      if (!isTreeCapture(source) || keyMismatch ||
          (!leaf && abs(sourceDepth - vEyeDepth) > 0.075 * sourceDepth + 0.03 + 0.55 * vHeight)) discard;
      // A displaced triangle must still land on the same visible tree. For a
      // leaf, any same-root part (leaf or bark) is valid; different trees are
      // rejected. Sky and ground are valid because leaves can form silhouette.
      ivec2 destination = ivec2(gl_FragCoord.xy);
      vec4 destinationId = texelFetch(uBiomeIds, destination, 0);
      float destinationDepth = eyeDepth(texelFetch(uDepth, destination, 0).r);
      if (leaf) {
        // A leaf can legitimately protrude toward the camera and form the
        // canopy silhouette. Do not depth-reject it against its own captured
        // crown; only reject a different tree that is actually in front.
        if (isTreeCapture(destinationId) && !all(equal(destinationId.xyz, source.xyz))) discard;
      } else {
        if (!all(equal(destinationId, source))) discard;
        if (abs(destinationDepth - sourceDepth) > 0.06 + 0.015 * sourceDepth + 2.0 * vHeight) discard;
      }
      vec4 profile = captureReliefProfile(source);
      vec3 macro = normalize(vBaseN);
      vec3 geo = cross(dpdx, dpdy);
      vec3 n = geo * inversesqrt(max(dot(geo, geo), 1e-20));
      if (dot(n, macro) < 0.0) n = -n;
      // The underlying mesh already carries its bark/leaf material. Only
      // add lighting from the displaced geometry here, not a second texture.
      float lighting = max(dot(n, uLightDir), 0.0) - max(dot(macro, uLightDir), 0.0);
      int captureTag = capturedBiome(source.r);
      int fogBiome = captureTag >= ${TREE_RELIEF_COUNT} ? captureTag - ${TREE_RELIEF_COUNT} : captureTag / ${TREE_SLOTS};
      float fogVisibility = hazeVisibilityBiome(vDisplacedRel, uCameraWorld[3].y, fogBiome);
      float weight = smoothstep(0.002, 0.032, vHeight) * fogVisibility * profile.w;
      float tint = max(0.45, 1.0 + weight * 0.44 * lighting);
      fragColor = linearToOutputTexel(vec4(mix(fogColorAt(fogBiome), capturedColor(vUv) * tint, fogVisibility), 1.0));
      #include <logdepthbuf_fragment>
      return;
    }
    // Reject bridges to a tree or to a different depth/material/biome layer.
    if ((treeCaptureEnabled && isTreeCapture(source)) || abs(sourceDepth - vEyeDepth) > 0.12 * sourceDepth + 0.06) discard;
    vec4 mask = texture(uMasks, vUv);
    int biome = uBiomesEnabled ? capturedBiome(source.r) : uFallbackBiome;
    // Interpolated mean squared difference is zero only when the contributing
    // vertices agree with the captured ID. Works for custom slots as well.
    float b = float(biome);
    int sand = sandKind(mask);
    float matchMaterial = sand > 0 ? vSand[sand - 1] : dot(mask, vMaterial);
    if (matchMaterial < 0.999 || vBiome.y - b * (2.0 * vBiome.x - b) > 0.001) discard;
    if (sand == 0 && mask.x < 0.5 && dot(mask, uLayerHeight[biome]) <= 0.002) discard;
    vec3 ground = capturedColor(vUv);
    vec3 litterColor = vLitter.x < 0.5 ? uLitterRockColor[biome] : uLitterStickColor[biome];

    vec3 macroN = normalize(vBaseN);
    vec3 geo = cross(dpdx, dpdy);
    vec3 n = geo * inversesqrt(max(dot(geo, geo), 1e-20));
    if (dot(n, macroN) < 0.0) n = -n;
    float visibility = hazeVisibilityBiome(vDisplacedRel, uCameraWorld[3].y, biome);
    float visibleRelief = smoothstep(0.002, 0.035, vHeight) * visibility;
    // Modulate the lighting of the captured color, never light or fog it twice.
    float lighting = max(dot(n, uLightDir), 0.0) - max(dot(macroN, uLightDir), 0.0);
    vec2 detailXZ = surfaceDetailXZ(vDisplacedRel.xz);
    vec3 detailPoint = vec3(detailXZ.x, vDisplacedRel.y + uCameraWorld[3].y, detailXZ.y);
    vec3 tint;
    if (mask.x > 0.0) {
      vec3 bladeTint = grassBladeTint(vGrassTip);
      mat3x2 leafGrain = mat3x2(0.87, -0.16, -0.14, 0.08, 0.50, 0.28);
      float density = uGrassDensity[biome];
      float fiber = filteredGrain((leafGrain * detailPoint) * density, (leafGrain * dpdx) * density, (leafGrain * dpdy) * density);
      if (vMeadowType.x > 0.5) {
        bladeTint *= mix(vec3(0.82, 1.04, 1.25), vec3(0.84, 1.13, 1.52), vGrassTip);
      } else if (vMeadowType.y > 0.5) {
        float seedHead = smoothstep(0.63, 0.93, vGrassTip) * smoothstep(-0.24, 0.20, fiber);
        bladeTint = mix(bladeTint * vec3(0.95, 1.15, 0.87), vec3(2.4, 1.9, 0.92), seedHead);
      }
      tint = bladeTint * (1.0 + 0.28*lighting + 0.32*fiber + vWindSheen);
    } else if (sand > 0) {
      float frequency = sandProfile(sand).y * (sand == 1 ? 15.0 : 19.0);
      float grit = filteredGrain(detailXZ * frequency, dpdx.xz * frequency, dpdy.xz * frequency);
      tint = vec3(1.0 + 0.66 * lighting + 0.23 * grit);
    } else {
      float frequency = max(1.0, dot(mask.yzw, uLayerDensity[biome].yzw)) * 2.4;
      float grit = filteredGrain(detailXZ * frequency, dpdx.xz * frequency, dpdy.xz * frequency);
      vec3 relief = vec3(0.31, 0.55, 0.36) * lighting + vec3(0.07, 0.18, 0.12) * grit;
      tint = vec3(1.0 + dot(mask.yzw, uStaticContrast[biome] * relief));
    }
    vec3 color = ground * mix(vec3(1.0), tint, visibleRelief);
    if (vLitter.a > 0.0) {
      float sun = max(dot(n, uLightDir), 0.0);
      vec3 litterBase = mix(ground, litterColor * (0.86 + 0.28 * vLitter.y), 0.90);
      vec3 litterLit = litterBase * (0.78 + 0.34 * sun + 0.30 * lighting);
      color = mix(color, litterLit, vLitter.a);
    }
    if (vMushroom.w > 0.0) {
      float r = length(vMushroom.xy);
      float cap = smoothstep(0.10, 0.34, r);
      vec3 mushroom = mix(uMushroomStemColor[biome], uMushroomCapColor[biome], cap);
      mushroom *= 0.82 + 0.30 * vMushroom.z;
      mushroom *= 0.80 + 0.32 * max(dot(n, uLightDir), 0.0) + 0.25 * lighting;
      color = mix(color, mushroom, smoothstep(0.02, 0.20, vMushroom.w));
    }
    if (mask.x > 0.5 && vMeadowType.z > 0.90 && vGrassTip > 0.79) {
      float r = length(vBlossom.xy);
      float rim = petalRim(vBlossom.xy, vBlossom.z);
      float footprint = max(length(petalDx), length(petalDy));
      float aa = clamp(footprint, 0.025, 0.25);
      float petal = (1.0 - smoothstep(rim - aa, rim + aa, r)) * smoothstep(0.79, 0.99, vGrassTip);
      // Fade unresolved chroma rather than flashing bright subpixel petals.
      petal *= 1.0 - smoothstep(0.34, 0.85, footprint);
      vec3 palette = vBlossom.z < 0.36 ? vec3(0.63, 0.22, 0.78)
                   : vBlossom.z < 0.64 ? vec3(0.94, 0.77, 0.25) : vec3(0.94, 0.88, 0.78);
      vec3 bloom = mix(vec3(0.81, 0.43, 0.04), palette, smoothstep(0.19 - aa * 0.5, 0.19 + aa * 0.5, r));
      bloom *= 0.62 + 0.38 * max(dot(n, uLightDir), 0.0);
      bloom = mix(skyRadiance(normalize(vDisplacedRel), uLightDir), bloom, visibility);
      color = mix(color, bloom, petal);
    }
    fragColor = linearToOutputTexel(vec4(color, 1.0));
    #include <logdepthbuf_fragment>
  }
`;

export class FoliagePass {
  readonly viewWind: ViewWindPass;
  private readonly contacts = new ContactTrail();
  private readonly fbo = new THREE.WebGLRenderTarget(1, 1, {
    count: 3, // lit color, material IDs, and regional biome ID
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
  });
  private middle?: THREE.WebGLRenderTarget;
  private distant?: THREE.WebGLRenderTarget;
  private nearResolved?: THREE.WebGLRenderTarget;
  private middleCapture?: THREE.WebGLRenderTarget;
  private distantCapture?: THREE.WebGLRenderTarget;
  private readonly grids: ({ geometry: THREE.PlaneGeometry; width: number; height: number; cell: number;
    stride: number; cols: number; rows: number } | undefined)[] = [];
  readonly treeReliefTextures = createTreeReliefTextures();
  private readonly litterTexture = createLitterTexture();
  private readonly copyQuad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly grid: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;
  private readonly blitMaterial: THREE.ShaderMaterial;
  private readonly blitQuad: THREE.Mesh;
  private readonly lightDir = new THREE.Vector3();
  private readonly cameraPosition = new THREE.Vector3();
  private readonly savedClear = new THREE.Color();
  private lastAz = -1;
  private lastEl = -1;
  private profileRevision = -1;
  private hasRelief = false;
  private windTime = 0;
  private fixedWindTime: number | null = null;

  constructor(private readonly settings: Settings, surfaceGrain: THREE.Texture) {
    this.viewWind = new ViewWindPass(settings);
    // Only the lit color is linearly filtered. Material IDs, biome IDs and
    // the depth attachment still use exact texels across surface boundaries.
    this.fbo.texture.minFilter = this.fbo.texture.magFilter = THREE.LinearFilter;
    const rows4 = () => ({ value: BIOMES.map(() => new THREE.Vector4()) });
    const rows3 = () => ({ value: BIOMES.map(() => new THREE.Vector3()) });
    this.blitMaterial = new THREE.ShaderMaterial({
      vertexShader: BLIT_VERTEX_GLSL,
      fragmentShader: BLIT_FRAGMENT_GLSL,
      depthTest: true, // WebGL can't write gl_FragDepth with the depth test disabled.
      depthFunc: THREE.AlwaysDepth,
      depthWrite: true,
      glslVersion: THREE.GLSL3,
      uniforms: { uColor: { value: this.fbo.texture }, uDepth: { value: this.fbo.depthTexture },
        uLogDepthRange: { value: 1 },
        uMiddleColor: { value: null }, uMiddleDepth: { value: null },
        uDistantColor: { value: null }, uDistantDepth: { value: null },
        uHasDistantLayer: { value: false }, uDistantRangeZ: { value: new THREE.Vector3() } },
    });
    this.blitQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blitMaterial);
    this.blitQuad.frustumCulled = false;
    this.copyQuad = new THREE.Mesh(this.blitQuad.geometry as THREE.PlaneGeometry, new THREE.ShaderMaterial({
      vertexShader: BLIT_VERTEX_GLSL, fragmentShader: COPY_FRAGMENT_GLSL, glslVersion: THREE.GLSL3,
      depthTest: true, depthFunc: THREE.AlwaysDepth, depthWrite: true,
      uniforms: { uColor: { value: null }, uDepth: { value: null } },
    }));
    this.copyQuad.frustumCulled = false;

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL,
      fragmentShader: FRAGMENT_GLSL,
      glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide, // displaced triangles can fold over; no back-face holes
      // The grid reconstructs the captured surface depth, so it would
      // z-fight with the opaque blit on sub-pixel camera motion. Bias the
      // reconstructed depth slightly toward the eye instead of disabling
      // depth testing, which would let relief punch through foreground trees.
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      uniforms: {
        uColor: { value: this.fbo.texture },
        uMasks: { value: this.fbo.textures[1] },
        uBiomeIds: { value: this.fbo.textures[2] },
        uViewWind: { value: this.viewWind.texture },
        uBiomesEnabled: { value: false },
        ...treeReliefUniforms(),
        ...fogUniforms(),
        uTreeWind: rows4(),
        uBushWind: rows4(),
        uBarkReliefTexture: { value: this.treeReliefTextures.bark },
        uLeafReliefTexture: { value: this.treeReliefTextures.leaf },
        uLeafReliefTexture2: { value: this.treeReliefTextures.leaf2 },
        uLeafReliefTexture3: { value: this.treeReliefTextures.leaf3 },
        uFallbackBiome: { value: 0 },
        uDepth: { value: this.fbo.depthTexture },
        uProjection: { value: new THREE.Matrix4() },
        uInvProjection: { value: new THREE.Matrix4() },
        uCameraWorld: { value: new THREE.Matrix4() },
        uDetailPhase: { value: new THREE.Vector2() },
        uSurfaceGrain: { value: surfaceGrain },
        uLogDepthRange: { value: 1 },
        uGuardPixels: { value: 2 },
        uGridNdcStep: { value: new THREE.Vector2() },
        uGrassDensity: { value: new Float32Array(BIOMES.length) },
        uLitterTexture: { value: this.litterTexture },
        uLitterAmount: { value: BIOMES.map(() => new THREE.Vector4()) },
        uLitterScale: { value: new Float32Array(BIOMES.length) },
        uLitterRockColor: { value: BIOMES.map(() => new THREE.Color()) },
        uLitterStickColor: { value: BIOMES.map(() => new THREE.Color()) },
        uMushroomAmount: { value: new Float32Array(BIOMES.length) },
        uMushroomHeight: { value: new Float32Array(BIOMES.length) },
        uMushroomVariation: { value: new Float32Array(BIOMES.length) },
        uMushroomCapColor: { value: BIOMES.map(() => new THREE.Color()) },
        uMushroomStemColor: { value: BIOMES.map(() => new THREE.Color()) },
        uFoliageStiffness: rows4(),
        uPlantContact: rows4(),
        uPlantRebound: rows4(),
        uSurfaceContact: { value: BIOMES.map(() => new THREE.Vector2()) },
        uSurfaceRebound: { value: BIOMES.map(() => new THREE.Vector2()) },
        ...this.contacts.uniforms,
        uGlobalRelief: { value: 1 },
        uSsdmRange: { value: 700 },
        uSsdmCutoffDepth: { value: 1 },
        uDistantWind: { value: new Float32Array(BIOMES.length) },
        uPlantAmount: rows4(),
        uPlantHeight: rows4(),
        uPlantVariation: rows4(),
        uMeadowSeedOffset: { value: new THREE.Vector2() },
        uMeadowEnabled: { value: false },
        uLayerHeight: rows4(),
        uLayerDensity: rows4(),
        uStaticContrast: rows3(),
        uSandRelief: { value: new THREE.Vector4() },
        uWindTime: { value: 0 },
        uWindDirection: { value: BIOMES.map(() => new THREE.Vector2()) },
        uWind: rows4(),
        uWindResponse: rows3(),
        uFogDensity: { value: DEFAULT_FOG_DENSITY },
        uHorizonHaze: { value: 1 },
        uFogRange: { value: TERRAIN_RADIUS },
        uLightDir: { value: this.lightDir },
      },
    });
    this.grid = new THREE.Mesh(new THREE.BufferGeometry(), this.material);
    this.grid.frustumCulled = false;
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, width), h = Math.max(1, height);
    if (w === this.fbo.width && h === this.fbo.height) return;
    this.fbo.setSize(w, h);
  }

  private drawRelief(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera,
                     capture: THREE.WebGLRenderTarget, layer: number, cell: number): void {
    const { width, height } = capture;
    let cached = this.grids[layer];
    if (!cached || cached.width !== width || cached.height !== height || cached.cell !== cell) {
      // Bound grid vertices per resolution layer independently of its pixel count.
      const stride = Math.max(cell, Math.sqrt(width * height / 1_200_000));
      const cols = Math.ceil(width / stride), rows = Math.ceil(height / stride);
      const geometry = new THREE.PlaneGeometry(2, 2, cols, rows);
      geometry.deleteAttribute('normal');
      cached?.geometry.dispose();
      cached = this.grids[layer] = { geometry, width, height, cell, stride, cols, rows };
    }
    this.grid.geometry = cached.geometry;
    const u = this.material.uniforms;
    u.uColor.value = capture.texture;
    u.uMasks.value = capture.textures[1];
    u.uBiomeIds.value = capture.textures[2];
    u.uDepth.value = capture.depthTexture;
    u.uGuardPixels.value = Math.ceil(cached.stride);
    u.uGridNdcStep.value.set(2 / cached.cols, 2 / cached.rows);
    this.material.uniformsNeedUpdate = true;
    renderer.render(this.grid, camera);
  }

  private resolveCapture(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera,
                         capture: THREE.WebGLRenderTarget, output: THREE.WebGLRenderTarget): void {
    renderer.setRenderTarget(output);
    const copy = this.copyQuad.material;
    copy.uniforms.uColor.value = capture.texture;
    copy.uniforms.uDepth.value = capture.depthTexture;
    copy.uniformsNeedUpdate = true;
    renderer.render(this.copyQuad, camera);
  }

  private disposeLayerCaptures(): void {
    this.middleCapture?.dispose(); this.middleCapture = undefined;
    this.distantCapture?.dispose(); this.distantCapture = undefined;
    this.nearResolved?.dispose(); this.nearResolved = undefined;
    for (const layer of [1, 2]) {
      this.grids[layer]?.geometry.dispose();
      this.grids[layer] = undefined;
    }
  }

  setTime(elapsed: number): void { this.windTime = elapsed; }
  setWalker(position: THREE.Vector3 | null, elapsed: number): void { this.contacts.update(position, elapsed); }

  /** Freeze only wind, for stills and deterministic render fixtures. */
  freezeWindAt(seconds: number | null): void { this.fixedWindTime = seconds; }
  get windElapsed(): number { return this.fixedWindTime ?? this.windTime; }

  private update(camera: THREE.PerspectiveCamera, layerEnd?: number): void {
    camera.updateWorldMatrix(true, false);
    const u = this.material.uniforms;
    u.uProjection.value.copy(camera.projectionMatrix);
    u.uInvProjection.value.copy(camera.projectionMatrixInverse);
    u.uCameraWorld.value.copy(camera.matrixWorld);
    const eye = this.cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    setSurfaceDetailPhase(u.uDetailPhase.value, eye.x, eye.z);
    u.uLogDepthRange.value = Math.log2(camera.far + 1);
    const s = this.settings;
    u.uGlobalRelief.value = s.get('globalDistantRelief', 1);
    const reliefRange = terrainReliefRange(s, layerEnd);
    u.uSsdmRange.value = reliefRange;
    u.uSsdmCutoffDepth.value = reliefRange > 0 ? Math.min(1, Math.log2(1 + reliefRange) / u.uLogDepthRange.value) : 1;
    u.uWindTime.value = this.windElapsed;
    u.uFogDensity.value = s.get('fogDensity', DEFAULT_FOG_DENSITY);
    updateFogUniforms(s, u);
    u.uHorizonHaze.value = s.get('horizonHaze', 100) / 100;
    u.uFogRange.value = terrainFogRange(s.get('terrainRange', 1), usesTerrainProxy(s), MAX_HORIZON_KM);

    // Same live sun angles as the terrain, for differential lighting.
    const az = this.settings.get('sunAzimuth', 35), el = this.settings.get('sunElevation', 55);
    if (az !== this.lastAz || el !== this.lastEl) {
      this.lastAz = az;
      this.lastEl = el;
      const a = THREE.MathUtils.degToRad(az), e = THREE.MathUtils.degToRad(el);
      const h = Math.cos(e);
      this.lightDir.set(h * Math.sin(a), Math.sin(e), h * Math.cos(a));
    }
  }

  private updateProfiles(): boolean {
    const s = this.settings, u = this.material.uniforms;
    if (this.profileRevision === s.revision) return this.hasRelief;
    this.profileRevision = s.revision;
    sandReliefProfile(s, u.uSandRelief.value);
    const { x: beach, z: inland } = u.uSandRelief.value;
    this.hasRelief = s.get('waterEnabled') > 0 && ((beach > 0.002 && s.get('waterOcean') > 0) ||
      (inland > 0.002 && s.get('waterRivers') + s.get('waterLakes') > 0));
    let meadow = false;
    const enabled = s.get('biomesEnabled', 1) > 0, fallback = s.fallbackBiome;
    u.uBiomesEnabled.value = enabled;
    u.uFallbackBiome.value = fallback;
    for (let biome = 0; biome < BIOMES.length; biome++) {
      if (!s.biomes[biome].active || (!enabled && biome !== fallback)) continue;
      const get = (key: string, fallback = 0) => s.get(biomeSettingKey(biome, key), fallback);
      const snow = get('snowCoverage', 1) > 0 ? get('snowHeight', 0.24) : 0;
      const stone = get('stoneHeight', 0.24), dirt = get('dirtHeight', 0.06);
      this.hasRelief ||= snow + stone + dirt > 0;
      u.uLayerHeight.value[biome].set(0, snow, stone, dirt);
      u.uLayerDensity.value[biome].set(0, get('snowDensity', 2), get('stoneDensity', 2.5), get('dirtDensity', 12));
      u.uStaticContrast.value[biome].set(get('snowContrast', 0.85), get('stoneContrast', 1), get('dirtContrast', 0.8));
      u.uSurfaceContact.value[biome].set(get('snowContact', 0.9), get('dirtContact', 0.75));
      u.uSurfaceRebound.value[biome].set(get('snowRebound', 0.35), get('dirtRebound', 0.15));
      const angle = THREE.MathUtils.degToRad(get('windDirection', 65));
      u.uWindDirection.value[biome].set(Math.sin(angle), Math.cos(angle));
      u.uWind.value[biome].set(get('windSpeed'), get('windGust', 0.75), get('windGustScale', 23), get('windTurbulence', 0.55));
      u.uWindResponse.value[biome].set(get('windShear', 0.65), get('windStiffness', 1), get('windFlutter', 0.45));
      u.uDistantWind.value[biome] = get('distantWind', 2);
      const covered = get('grassAmount', 0.85) > 0;
      u.uGrassDensity.value[biome] = get('grassDensity', 24);
      const litterAmount = get('litterAmount', 0.55), litterRocks = get('litterRocks', 0.55);
      const litterSticks = get('litterSticks', 0.38);
      u.uLitterAmount.value[biome].set(litterAmount, litterRocks, litterSticks, 0);
      u.uLitterScale.value[biome] = get('litterScale', 0.85);
      u.uLitterRockColor.value[biome].setHex(get('litterRockColor', 0x77746c));
      u.uLitterStickColor.value[biome].setHex(get('litterStickColor', 0x574330));
      const mushroomAmount = get('mushroomAmount', 0.30), mushroomHeight = get('mushroomHeight', 0.28);
      u.uMushroomAmount.value[biome] = mushroomAmount;
      u.uMushroomHeight.value[biome] = mushroomHeight;
      u.uMushroomVariation.value[biome] = get('mushroomVariation', 0.30);
      u.uMushroomCapColor.value[biome].setHex(get('mushroomCapColor', 0x9a5238));
      u.uMushroomStemColor.value[biome].setHex(get('mushroomStemColor', 0xd8c8a6));
      meadow ||= mushroomAmount > 0 && mushroomHeight > 0.002;
      this.hasRelief ||= litterAmount > 0 && litterRocks + litterSticks > 0;
      this.hasRelief ||= mushroomAmount > 0 && mushroomHeight > 0.002;
      ['grass', ...MEADOW_SPECIES].forEach((prefix, slot) => {
        const amount = get(`${prefix}Amount`, slot === 0 ? 0.85 : 0), height = get(`${prefix}Height`, slot === 0 ? 0.35 : 0);
        u.uPlantAmount.value[biome].setComponent(slot, amount);
        u.uPlantHeight.value[biome].setComponent(slot, height);
        u.uPlantVariation.value[biome].setComponent(slot, get(`${prefix}Variation`));
        u.uFoliageStiffness.value[biome].setComponent(slot, get(`${prefix}Stiffness`, 1));
        u.uPlantContact.value[biome].setComponent(slot, get(`${prefix}Contact`, 0.85));
        u.uPlantRebound.value[biome].setComponent(slot, get(`${prefix}Rebound`, 2.8));
        const active = covered && amount > 0 && height > 0.002;
        this.hasRelief ||= active;
        meadow ||= active && slot > 0;
      });
    }
    const seed = s.get('terrainSeed');
    u.uMeadowSeedOffset.value.set(73.173 * seed, -37.819 * seed);
    u.uMeadowEnabled.value = meadow;
    return this.hasRelief;
  }

  private distanceTarget(scale: number, target?: THREE.WebGLRenderTarget, capture = false): THREE.WebGLRenderTarget {
    const width = Math.max(1, Math.round(this.fbo.width * scale));
    const height = Math.max(1, Math.round(this.fbo.height * scale));
    if (target?.width === width && target.height === height) return target;
    // Replace both attachments on resize to keep the depth buffer in sync.
    target?.dispose();
    const result = new THREE.WebGLRenderTarget(width, height, {
      count: capture ? 3 : 1,
      minFilter: capture ? THREE.NearestFilter : THREE.LinearFilter,
      magFilter: capture ? THREE.NearestFilter : THREE.LinearFilter,
      depthTexture: new THREE.DepthTexture(width, height, THREE.UnsignedIntType),
    });
    result.texture.minFilter = result.texture.magFilter = THREE.LinearFilter;
    return result;
  }

  /** Capture terrain and nearby trees once, then draw the shared SSDM grid. */
  renderToScreen(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
                 windDelta = 0, forest?: Forest, terrain?: Terrain, output: THREE.WebGLRenderTarget | null = null, scatter?: GroundScatter): boolean {
    const scale = this.settings.get('distantRenderScale', 60) / 100;
    const start = this.settings.get('distantRenderStart', 1000);
    const end = Math.max(start + 200, this.settings.get('distantRenderEnd', 6000));
    const mid = Math.sqrt(start * end);
    const captureTrees = false;
    // Keep the terrain-only shader free of tree samples and varyings, e.g.
    // in meadow worlds or when all trees on screen are impostors.
    if (captureTrees !== ('SSDM_TREES' in this.material.defines)) {
      if (captureTrees) this.material.defines.SSDM_TREES = 1;
      else delete this.material.defines.SSDM_TREES;
      this.material.needsUpdate = true;
    }
    if (forest) {
      this.material.uniforms.uTreeRelief.value = forest.reliefUniforms.uTreeRelief.value;
      this.material.uniforms.uTreeWind.value = forest.treeWind;
    }
    if (scatter) {
      this.material.uniforms.uBushRelief.value = scatter.reliefUniforms.uBushRelief.value;
      this.material.uniforms.uBushWind.value = scatter.bushWind;
    }
    const drawGrid = this.grid.visible && (this.updateProfiles() || (scatter?.hasBushCapture ?? false));
    const split = !!terrain?.ready && scale < 1 && start < camera.far;
    // In no-fade mode resolve geometry at each layer's own resolution.
    // The budgeted path keeps its cheap color/depth-only distant layers.
    const layerRelief = split && drawGrid && this.settings.get('ssdmRange', 700) === 0;
    if (!layerRelief && this.nearResolved) this.disposeLayerCaptures();
    if (!split) {
      this.middle?.dispose();
      this.distant?.dispose();
      this.middle = this.distant = undefined;
    }
    const cell = Math.max(1, Math.round(this.settings.get('gridCell', 1)));
    if (drawGrid) {
      this.update(camera, split ? mid : undefined);
      this.contacts.prepare(this.cameraPosition);
    }

    const prevAutoClear = renderer.autoClear;
    const prevAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.savedClear);
    renderer.autoClear = false;
    try {
      this.viewWind.update(renderer, camera, windDelta);
      this.material.uniforms.uViewWind.value = this.viewWind.texture;
      if (split) {
        this.middle = this.distanceTarget(Math.sqrt(scale), this.middle);
        this.distant = this.distanceTarget(scale, this.distant);
        if (layerRelief) {
          this.nearResolved = this.distanceTarget(1, this.nearResolved);
          this.middleCapture = this.distanceTarget(Math.sqrt(scale), this.middleCapture, true);
          this.distantCapture = this.distanceTarget(scale, this.distantCapture, true);
        }
        renderer.setClearColor(0x000000, 0);
        for (const layer of [2, 3] as const) {
          const near = layer === 2 ? start : mid;
          const output = layer === 2 ? this.middle : this.distant;
          const capture = layer === 2 ? this.middleCapture : this.distantCapture;
          const meshesReach = forest?.meshesReach(near) ?? false;
          terrain!.setDistanceLayer(layer, start, mid, end);
          renderer.setRenderTarget(capture ?? output);
          renderer.clear(true, true, false);
          renderer.render(terrain!.group, camera);
          if (capture) {
            if (meshesReach) { /* trees and bushes use static materials, not SSDM capture */ }
            this.resolveCapture(renderer, camera, capture, output);
            this.drawRelief(renderer, camera, capture, layer - 1, cell);
          }
          if (forest) forest.render(renderer, camera, !!capture || !meshesReach);
        }
        terrain!.setDistanceLayer(1);
      }
      renderer.setRenderTarget(this.fbo);
      // Sky bypasses the material attachment via the cleared depth value.
      renderer.setClearColor(scene.background instanceof THREE.Color ? scene.background : 0xbcd2e6, 1);
      renderer.clear(true, true, false);
      renderer.render(scene, camera);

      const near = this.nearResolved ?? this.fbo;
      if (this.nearResolved) {
        this.resolveCapture(renderer, camera, this.fbo, near);
        this.drawRelief(renderer, camera, this.fbo, 0, cell);
      }
      renderer.setRenderTarget(output);
      // The fullscreen pass replaces every pixel's color and depth.
      const blit = this.blitMaterial.uniforms;
      blit.uColor.value = near.texture;
      blit.uDepth.value = near.depthTexture;
      blit.uLogDepthRange.value = Math.log2(camera.far + 1);
      blit.uHasDistantLayer.value = split;
      blit.uMiddleColor.value = this.middle?.texture ?? null;
      blit.uMiddleDepth.value = this.middle?.depthTexture ?? null;
      blit.uDistantColor.value = split ? this.distant!.texture : null;
      blit.uDistantDepth.value = split ? this.distant!.depthTexture : null;
      blit.uDistantRangeZ.value.set(Math.log2(1 + start), Math.log2(1 + mid), Math.log2(1 + end)).divideScalar(blit.uLogDepthRange.value);
      renderer.render(this.blitQuad, camera);
      if (drawGrid && !layerRelief) this.drawRelief(renderer, camera, this.fbo, 0, cell);
    } finally {
      if (split) terrain!.setDistanceLayer(0);
      renderer.setRenderTarget(null);
      renderer.setClearColor(this.savedClear, prevAlpha);
      renderer.autoClear = prevAutoClear;
    }
    return split;
  }

  dispose(): void {
    this.viewWind.dispose();
    this.fbo.dispose();
    this.middle?.dispose();
    this.distant?.dispose();
    this.disposeLayerCaptures();
    this.material.dispose();
    this.blitMaterial.dispose();
    this.copyQuad.material.dispose();
    this.treeReliefTextures.bark.dispose();
    this.treeReliefTextures.leaf.dispose();
    this.treeReliefTextures.leaf2.dispose();
    this.treeReliefTextures.leaf3.dispose();
    this.litterTexture.dispose();
    (this.grids[0]?.geometry ?? this.grid.geometry).dispose();
    this.blitQuad.geometry.dispose();
  }
}
