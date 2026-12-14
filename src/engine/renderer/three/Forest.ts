import * as THREE from 'three';
import type { Settings } from '../../settings/Settings';
import { BIOMES, biomeSettingKey } from '../../settings/Biomes';
import { CANOPY_START_DISTANCE, elevationKey, TERRAIN_RADIUS, type Terrain } from '../../world/Terrain';
import { FOREST_FIELD_GLSL, GROVE_CARD_START, GROVE_CARD_END, GROVE_VARIANTS, groveNoise as groves, TREE_HEIGHT_GROVE, TREE_HEIGHT_RANDOM, TREE_MIN_HEIGHT, TREE_SITE_SPACING, TREE_WIDTH_BASE, TREE_WIDTH_GROVE, TREE_WIDTH_RANDOM, treeRandom as random, treeSiteProbability } from '../../world/ForestField';
import { HAZE_GLSL, SKY_GLSL } from '../AtmosphereGLSL';
import { DISTANCE_LAYER_GLSL } from '../DistanceLayers';
import { SUN_SHADOW_GLSL } from '../SunlightGLSL';
import { TREE_CAPTURE_GLSL, TREE_RELIEF_GLSL, treeReliefUniforms } from '../ssdm/TreeRelief';
import { SURFACE_DETAIL_GLSL } from '../SurfaceDetail';
import type { createTreeReliefTextures } from './TreeReliefTextures';
import { TREE_SLOTS, type TreeShape } from '../../settings/TreeTypes';
import { bakeTreeCard, buildTreeCard, buildTreeMesh, packTreeCards, TREE_CARD_BOTTOM, TREE_CARD_LAYERS, TREE_CARD_TOP, TREE_CARD_VIEWS, TREE_CARD_WIDTH } from './TreeAssets';
import { bakeGrove, type GroveTree } from './GroveSnapshots';
import { FOREST_GROUND_LOOKUP, FOREST_ROOT_BLOCK as ROOT_BLOCK, ForestGroundCache } from './ForestGroundCache';

// The elevated shell fills in the crown mass. Progressively sampled groups
// of actual tree sites supply side silhouettes, including along ridgelines.
const BANDS = [
  { step: TREE_SITE_SPACING, radius: CANOPY_START_DISTANCE + 80, blend: 160 },
  // Intermediate strides smooth density steps. Their bands start earlier
  // than the old four-band setup to keep the total card budget comparable.
  // Far impostors cost a fixed vertex/shadow fetch even when a card is only
  // a few pixels tall. Wider strides and a stable far-density roll keep the
  // canopy/grove shell as the dominant far silhouette while halving the
  // instance count. Near cards are untouched.
  { step: 16, radius: 1180, blend: 330 },
  { step: 24, radius: 1800, blend: 470 },
  // The last sparse cards hand off to depth-baked whole stands.
  { step: 40, radius: GROVE_CARD_START, blend: GROVE_CARD_END - GROVE_CARD_START },
];
const ORIGIN_STEP = 64;
const SCALE_MAX = 1.15;
const groveFadeStart = (reach: number) => Math.min(GROVE_CARD_START, reach * 0.80);
const individualReach = (settings: Settings) => Math.min(GROVE_CARD_END,
  settings.get('forestDetailDistance', 1800), TERRAIN_RADIUS * settings.get('terrainRange', 1));
// Stagger whole-tree mesh/card switches over a broad, size-relative band.
// Sharing the same threshold preserves silhouettes without a forest-wide pop.
const MESH_FADE_START = 48;
const MESH_FADE_END = 200;
const MESH_REFERENCE_SIZE = 22; // metres; keep the existing handoff for a typical tree
const LOD_PACK_STEP = 32;
const LOD_PACK_PADDING = Math.hypot(LOD_PACK_STEP / 2, LOD_PACK_STEP / 2);
// Widest mesh handoff, independent of camera height or adaptive resolution.
const MESH_REACH_MAX = MESH_FADE_END * SCALE_MAX / MESH_REFERENCE_SIZE;
const TREE_CARD_CUTOFF = 0.06;
const CARD_NEAR_START = 180;
const CARD_NEAR_DENSITY = 0.45;
const CARD_FAR_START = 850;
const CARD_FAR_DENSITY = 1.00;
const capacity = (radius: number, step: number) => (2 * Math.ceil(radius / step) + 2) ** 2;
const TREE_CAPACITY = BANDS.reduce((total, { step, radius, blend }) =>
  total + capacity(radius + blend, step), 0);
const BAND_ENDS = BANDS.map(({ radius, blend }) => radius + blend);

function bandFade(d: number, band: number): number {
  return THREE.MathUtils.smoothstep(d, BANDS[band].radius, BAND_ENDS[band]);
}

const VERTEX = /* glsl */ `
  attribute vec4 aTree; // local XZ, height, crown width
  attribute vec3 aFade; // stable handoff roll, mesh candidate, ground-cache texel index
  uniform vec3 uLightDir, uTreeLodEye;
  uniform float uTreeLodScale, uTreeWindTime;
  uniform vec4 uTreeWind[${BIOMES.length}]; // direction, gust, reciprocal wavelength
  uniform vec2 uTreeWindMotion[${BIOMES.length}]; // flexibility-adjusted strength, gust phase speed
  uniform vec2 uTreeMeshExtent[${BIOMES.length * TREE_SLOTS}]; // height and diameter in mesh units
  varying vec3 vRay;
  varying vec3 vTint;
  varying vec2 vCardUv;
  #ifdef FOREST_CARD
    flat varying float vCardView;
    flat varying float vCardFar;
    flat varying float vCardFast;
    flat varying int vCardAsset;
    #ifndef FOREST_SHADOW
      flat varying vec3 vTreeTransform; // yaw axis, width-to-height normal scale
      flat varying float vCardLayerRoll;
    #endif
  #endif
  #ifndef FOREST_SHADOW
    varying vec3 vTreeRestRay;
    flat varying int vTreeMaterialTag;
    #ifdef FOREST_MESH
      attribute float aFoliage;
      varying vec3 vTreeMaterialNormal;
      flat varying float vTreeFoliage;
    #endif
  #endif
  #ifdef FOREST_CAPTURE
    varying float vCaptureBend;
    flat varying vec4 vCaptureId;
  #endif
  #include <common>
  #include <logdepthbuf_pars_vertex>
  ${FOREST_FIELD_GLSL}
  ${FOREST_GROUND_LOOKUP}

  void main(){
    vec4 ground = round(texelFetch(uForestGround, forestTexel(int(aFade.z)), 0) * 255.0);
    int tag = max(0, int(ground.a) - 1);
    vec3 size = uTreeSize[tag].xyz;
    int type = int(size.z);
    bool rejected = ground.a < 1.0;
    #ifdef FOREST_MESH
      rejected = rejected || type != TREE_MESH_TYPE;
    #endif
    if (rejected) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      #include <logdepthbuf_vertex>
      return;
    }
    float floorY = dot(ground.rgb, vec3(65536.0, 256.0, 1.0)) / 1024.0 - 8192.0;
    int biome = tag / TREE_SLOTS;
    float treeline = uForestProfiles[biome].z;
    float treeHeight = aTree.z * size.x;
    float treeWidth = aTree.w * size.y;
    float angle = 38.0 * aTree.z;
    mat2 turn = mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
    float climate = 1.0 - smoothstep(treeline - 120.0, treeline, floorY);
    treeHeight *= mix(0.55, 1.0, climate);
    vec3 rootLocal = vec3(aTree.x, floorY, aTree.y);
    vec3 rootWorld = (modelMatrix * vec4(rootLocal, 1.0)).xyz;
    bool useMesh = false;
    if (aFade.y > 0.5) {
      vec2 dimensions = uTreeMeshExtent[type] * vec2(treeHeight, treeWidth);
      vec3 center = rootWorld + vec3(0.0, 0.5 * dimensions.x, 0.0);
      float relativeDistance = distance(uTreeLodEye, center) / (max(dimensions.x, dimensions.y) * uTreeLodScale);
      float transition = smoothstep(${MESH_FADE_START}.0, ${MESH_FADE_END}.0, relativeDistance);
      useMesh = transition < aFade.x;
    }
    // Both passes make the same decision using the player eye and the
    // planted profile, including when the light camera renders the caster.
    #ifdef FOREST_MESH
      rejected = !useMesh;
    #else
      rejected = useMesh;
    #endif
    if (rejected) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      #include <logdepthbuf_vertex>
      return;
    }
    float height = position.y * treeHeight;
    float bendHeight = clamp(position.y, 0.0, 1.2);
    vec2 sway = vec2(0.0);
    float swayAmount = 0.0;
    vec2 motion = uTreeWindMotion[biome];
    if (motion.x > 0.0) {
      vec4 wind = uTreeWind[biome];
      float phase = dot(rootWorld.xz, wind.xy) * wind.w - uTreeWindTime * motion.y;
      // One travelling gust per root. The shared mesh/card shear keeps the
      // root planted and avoids doing leaf wind simulations at distance.
      float gust = 0.58 + 0.27 * wind.z + (0.18 + 0.18 * wind.z) * sin(phase);
      swayAmount = treeHeight * min(0.10, motion.x * gust);
      sway = wind.xy * swayAmount;
    }
    vec3 local;
    #ifdef FOREST_CARD
      vCardAsset = type;
      vCardFar = aFade.y < -0.5 ? 1.0 : 0.0;
      vCardFast = aFade.y < 0.5 ? 1.0 : 0.0;
      #ifndef FOREST_SHADOW
        vTreeTransform = vec3(turn[0], treeWidth / treeHeight);
        vCardLayerRoll = fract(aFade.x * 163.79 + 0.37);
      #endif
      #ifdef FOREST_SHADOW
        vec3 toEye = uLightDir;
      #else
        vec3 toEye = cameraPosition - rootWorld;
      #endif
      vec2 flatEye = toEye.xz;
      float horizontal = length(flatEye);
      // A tilted side silhouette makes crowns point away from their roots
      // like spokes when viewed from above. Use a fixed world-oriented crown
      // plane with the actual top bake there, with a per-tree angular handoff.
      float crownY = 0.84 * treeHeight;
      #ifdef FOREST_SHADOW
        float overhead = toEye.y;
      #else
        float crownRise = toEye.y - crownY;
        float overhead = crownRise / max(length(vec2(horizontal, crownRise)), 0.001);
      #endif
      float topChance = smoothstep(0.49, 0.83, overhead);
      if (topChance > fract(aTree.z * 333.913)) {
        vCardView = 8.0;
        vec2 crownXZ = turn * ((uv - 0.5) * vec2(${TREE_CARD_WIDTH}, -${TREE_CARD_WIDTH}) * treeWidth);
        local = rootLocal + vec3(crownXZ.x, crownY, crownXZ.y);
      } else {
        vec3 side = horizontal > 0.001 ? normalize(vec3(flatEye.y, 0.0, -flatEye.x))
          : normalize(vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]));
        vec2 localEye = transpose(turn) * flatEye;
        float azimuth = horizontal > 0.001 ? atan(localEye.x, localEye.y) : 0.0;
        vCardView = mod(azimuth * (4.0 / PI) + 8.0, 8.0);
        // Side bakes are upright. Tilting one toward the camera rotates the
        // trunk and squashes the mismatch into the terrain at the root.
        local = rootLocal + side * position.x * treeWidth + vec3(0.0, height, 0.0);
      }
    #else
      vec2 offset = turn * position.xz * treeWidth;
      local = vec3(aTree.x + offset.x, floorY + height, aTree.y + offset.y);
    #endif
    #ifdef FOREST_CARD
      // Linear shear anchors y=0 inside an upright quad without tessellating
      // it. Top cards move with the crown instead of bending the whole plane.
      vec2 meshOffset = sway * (vCardView >= 8.0 ? 0.84 * 0.84 : position.y);
      local.xz += meshOffset;
    #else
      float meshBend = swayAmount * bendHeight * bendHeight;
      vec2 meshOffset = uTreeWind[biome].xy * meshBend;
      local.xz += meshOffset;
      #ifdef FOREST_CAPTURE
        vCaptureBend = meshBend;
      #endif
    #endif
    vec4 view = modelViewMatrix * vec4(local, 1.0);
    vRay = transpose(mat3(viewMatrix)) * view.xyz;
    #ifndef FOREST_SHADOW
      vTreeRestRay = vRay - vec3(meshOffset.x, 0.0, meshOffset.y);
      vTreeMaterialTag = tag;
    #endif
    float shade = 0.83 + 0.28 * fract(12.17 * aTree.z);
    vec3 variation = mix(vec3(0.94, 1.02, 0.86), vec3(1.10, 0.98, 0.82), fract(3.14 * aTree.z));
    #ifdef FOREST_CARD
      vTint = variation * shade;
      vCardUv = uv;
    #else
      vec2 leafN = turn * normal.xz;
      float normalY = normal.y * treeWidth / treeHeight - dot(leafN, sway) * (2.0 * bendHeight / treeHeight);
      vec3 N = normalize(vec3(leafN.x, normalY, leafN.y));
      float ambient = mix(0.34, 0.69, 0.5 + 0.5 * N.y);
      float sun = max(0.0, dot(N, uLightDir));
      vTint = color * variation * shade * (ambient + sun * 0.48);
      vCardUv = vec2(0.0);
      #ifndef FOREST_SHADOW
        vTreeMaterialNormal = N;
        vTreeFoliage = aFoliage;
      #endif
      #ifdef FOREST_CAPTURE
        int id = int(aFade.z);
        vCaptureId = vec4(float(tag), float(id & 255), float((id >> 8) & 255), aFoliage > 0.5 ? 128.0 : 64.0) / 255.0;
      #endif
    #endif
    gl_Position = projectionMatrix * view;
    #include <logdepthbuf_vertex>
  }
`;

const FRAGMENT = /* glsl */ `
  uniform vec3 uLightDir;
  varying vec3 vRay;
  varying vec3 vTint;
  varying vec2 vCardUv;
  #ifdef FOREST_CARD
    uniform highp sampler2DArray uTreeAtlas, uTreeAtlasDiagonal;
    flat varying float vCardView;
    flat varying float vCardFar;
    flat varying float vCardFast;
    flat varying int vCardAsset;
    #ifndef FOREST_SHADOW
      uniform highp sampler2DArray uTreeNormals, uTreeNormalsDiagonal;
      flat varying vec3 vTreeTransform;
      flat varying float vCardLayerRoll;
    #endif
  #endif
  #ifndef FOREST_SHADOW
    varying vec3 vTreeRestRay;
    flat varying int vTreeMaterialTag;
    #ifdef FOREST_MESH
      varying vec3 vTreeMaterialNormal;
      flat varying float vTreeFoliage;
    #endif
    ${SURFACE_DETAIL_GLSL}
    ${TREE_RELIEF_GLSL}

    vec3 shadeTreeMaterial(bool leaf, vec3 n, vec3 restDx, vec3 restDy, float weight){
      vec4 profile = uTreeRelief[vTreeMaterialTag];
      float strength = smoothstep(0.002, 0.032, leaf ? profile.x : profile.y) * profile.w * weight;
      if (strength <= 0.0) return vec3(1.0);
      mat3x2 project = treeReliefProjection(leaf);
      float footprint = max(length(project * restDx), length(project * restDy)) * profile.z;
      vec2 xz = surfaceDetailXZAtPhase(vTreeRestRay.xz, surfaceDetailPhase(cameraPosition.xz));
      vec2 point = project * vec3(xz.x, vTreeRestRay.y + cameraPosition.y, xz.y) * profile.z;
      vec4 grain = treeReliefMaterialLite(point, footprint, leaf);
      vec3 slope = treeReliefSlope(grain, leaf);
      slope -= n * dot(slope, n);
      vec3 textured = normalize(n - slope * (leaf ? 0.19 : 0.28));
      float lighting = max(dot(textured, uLightDir), 0.0) - max(dot(n, uLightDir), 0.0);
      vec3 tint;
      if (leaf) {
        // Veins and margins are part of the same SSDM leaf texture: bright
        // veins, darker margins, and per-leaf age variation.
        float leafTone = smoothstep(0.18, 0.90, grain.g);
        float vein = smoothstep(0.58, 0.92, grain.g) * smoothstep(0.10, 0.72, grain.r);
        float margin = 1.0 - smoothstep(0.10, 0.55, grain.r);
        tint = mix(vec3(0.52, 0.67, 0.44), vec3(1.24, 1.17, 0.80), leafTone);
        tint *= mix(0.78, 1.12, smoothstep(0.05, 0.82, grain.r));
        tint += vec3(0.10, 0.13, 0.035) * vein - vec3(0.12, 0.10, 0.06) * margin;
      } else {
        tint = vec3(mix(0.65, 1.23, smoothstep(0.25, 0.83, grain.g)));
      }
      // Backlit leaves transmit a little sunlight. The view ray is world
      // camera-relative, so this works for captured meshes and cards alike.
      float back = leaf ? pow(max(0.0, dot(normalize(vRay), uLightDir)), 3.0) : 0.0;
      vec3 sheen = vec3(0.28, 0.38, 0.11) * (back * 0.55);
      return max(vec3(0.45), vec3(1.0) + strength * (tint - 1.0 + 0.52 * lighting) + sheen);
    }
  #endif
  layout(location = 0) out vec4 outColor;
  #ifdef FOREST_CAPTURE
    layout(location = 1) out vec4 outTreeNormal;
    layout(location = 2) out vec4 outTreeId;
    varying float vCaptureBend;
    flat varying vec4 vCaptureId;
    ${TREE_CAPTURE_GLSL}
  #endif
  #include <logdepthbuf_pars_fragment>
  #ifndef FOREST_SHADOW
    ${SKY_GLSL}
    ${HAZE_GLSL}
    ${SUN_SHADOW_GLSL}
    ${DISTANCE_LAYER_GLSL}
  #endif
  // Only used by the separate render-resolution transition, not tree LOD.
  float layerDither(vec2 p){ return fract(52.9829189 * fract(dot(floor(p), vec2(0.06711056, 0.00583715)))); }
  #ifdef FOREST_CARD
    // One UV spans the full card: these thresholds correspond to ~48–72
    // rendered pixels across its shorter axis, before texture softness.
    const float TREE_VIEW_BLEND_START = 1.0 / 72.0;
    const float TREE_VIEW_BLEND_END = 1.0 / 48.0;
    // Keep baked normals/relief until the crown is about 16-32 px across.
    const float TREE_NORMAL_FULL = 1.0 / 32.0;
    const float TREE_NORMAL_NONE = 1.0 / 16.0;
    bool diagonalView(int view){ return (view & 1) != 0; }
    vec3 cardSampleAt(int view){
      int layers = diagonalView(view) ? ${TREE_CARD_VIEWS} : ${TREE_CARD_LAYERS};
      return vec3(vCardUv, float(vCardAsset * layers + view / 2));
    }
    vec4 sampleCard(int view, vec2 dx, vec2 dy){
      vec3 at = cardSampleAt(view);
      #ifdef FOREST_SHADOW
        // The shadow map only needs the silhouette. A coarser mip keeps the
        // caster cheap without changing the depth-tested card.
        return diagonalView(view) ? textureLod(uTreeAtlasDiagonal, at, 1.0) : textureLod(uTreeAtlas, at, 1.0);
      #else
        return diagonalView(view) ? textureGrad(uTreeAtlasDiagonal, at, dx, dy) : textureGrad(uTreeAtlas, at, dx, dy);
      #endif
    }
    #ifndef FOREST_SHADOW
      vec4 sampleCardSurface(int view, vec2 dx, vec2 dy){
        vec3 at = cardSampleAt(view);
        return diagonalView(view) ? textureGrad(uTreeNormalsDiagonal, at, dx, dy) : textureGrad(uTreeNormals, at, dx, dy);
      }
    #endif
  #endif

  void main(){
    vec3 rgb = vTint;
    #ifndef FOREST_SHADOW
      vec3 restDx = dFdx(vTreeRestRay), restDy = dFdy(vTreeRestRay);
    #endif
    #ifdef FOREST_CARD
      vec2 dx = dFdx(vCardUv), dy = dFdy(vCardUv);
      float cardFootprint = max(length(dx), length(dy));
    #endif
    #ifndef FOREST_SHADOW
      float depth = 1.0 / gl_FragCoord.w;
      if (skipTerrainLayer(depth)) discard;
      float layerCoverage = nearLayerCoverage(depth);
      #ifdef FOREST_CARD
        // Keep a coherent tree silhouette throughout a resolution-layer
        // handoff. Pixel dithering leaves little dark holes in small cards.
        if (vCardLayerRoll >= layerCoverage) discard;
      #else
        if (layerCoverage < 1.0 && layerDither(gl_FragCoord.xy + vec2(13, 79)) >= layerCoverage) discard;
      #endif
    #endif
    #include <logdepthbuf_fragment>
    #ifdef FOREST_CARD
      int view = vCardView >= 8.0 ? 8 : int(floor(vCardView + 0.5)) % 8;
      #ifdef FOREST_SHADOW
        if (sampleCard(view, dx, dy).a < ${TREE_CARD_CUTOFF.toFixed(3)}) discard;
      #else
        // Blend resolved side bakes before cutting out their silhouette.
        // Alpha-weight the color and normals so empty texels can't tint it.
        int nextView = view;
        float angularBlend = 0.0;
        if (vCardView < 8.0 && cardFootprint < TREE_VIEW_BLEND_END) {
          int firstView = int(floor(vCardView));
          nextView = (firstView + 1) % 8;
          float phase = fract(vCardView);
          float halfWidth = mix(0.50, 0.01, smoothstep(TREE_VIEW_BLEND_START, TREE_VIEW_BLEND_END, cardFootprint));
          angularBlend = smoothstep(0.5 - halfWidth, 0.5 + halfWidth, phase);
          view = angularBlend < 1.0 ? firstView : nextView;
        }
        vec4 card = sampleCard(view, dx, dy);
        float normalMix = 0.0;
        if (angularBlend > 0.0 && angularBlend < 1.0) {
          vec4 next = sampleCard(nextView, dx, dy);
          float coverage = mix(card.a, next.a, angularBlend);
          normalMix = angularBlend * next.a / max(coverage, 0.0001);
          card = vec4(mix(card.rgb, next.rgb, normalMix), coverage);
        }
        // Coverage-preserving mips are useful while a crown is resolved.
        // When it is only a couple of pixels wide, let that cutout dissolve
        // into the grove instead of leaving an isolated opaque dot.
        float cutoff = ${TREE_CARD_CUTOFF.toFixed(3)};
        if (card.a < cutoff) discard;
        float lodLighting = 0.61 + 0.28 * max(0.0, uLightDir.y);
        float normalDetail = vCardFar > 0.5 ? 0.0
          : 1.0 - smoothstep(TREE_NORMAL_FULL, TREE_NORMAL_NONE, cardFootprint);
        if (normalDetail > 0.0) {
          vec4 surface = sampleCardSurface(view, dx, dy);
          if (normalMix > 0.0) surface = mix(surface, sampleCardSurface(nextView, dx, dy), normalMix);
          vec3 N = surface.rgb * 2.0 - 1.0;
          vec2 yaw = vTreeTransform.xy;
          vec2 xz = mat2(yaw.x, yaw.y, -yaw.y, yaw.x) * N.xz;
          N = normalize(vec3(xz.x, N.y * vTreeTransform.z, xz.y));
          float ambient = mix(0.34, 0.69, 0.5 + 0.5 * N.y);
          float sun = max(0.0, dot(N, uLightDir));
          lodLighting = mix(lodLighting, ambient + sun * 0.48, normalDetail);
          rgb *= shadeTreeMaterial(surface.a >= 0.5, N, restDx, restDy, normalDetail);
        }
        rgb *= card.rgb * lodLighting;
      #endif
    #endif
    #if defined(FOREST_MESH) && !defined(FOREST_SHADOW)
      rgb *= shadeTreeMaterial(vTreeFoliage > 0.5, normalize(vTreeMaterialNormal), restDx, restDy, 1.0);
    #endif
    #ifdef FOREST_SHADOW
      outColor = vec4(1.0);
    #else
      vec3 shadowSample = cameraPosition + vRay + uLightDir * 0.8;
      #ifdef FOREST_CARD
        float shadow = vCardFast > 0.5 ? sunVisibilityFast(shadowSample) : sunVisibility(shadowSample);
      #else
        float shadow = sunVisibility(shadowSample);
      #endif
      rgb *= mix(0.19, 0.62, sunDaylight(uLightDir)) * sunAmbient(shadow) + sunDirect(uLightDir) * (0.42 * shadow);
      vec3 hazed = mix(skyRadiance(normalize(vRay), uLightDir), rgb, hazeVisibility(vRay, cameraPosition.y));
      outColor = linearToOutputTexel(vec4(hazed, 1.0));
      #ifdef FOREST_CAPTURE
        outTreeNormal = vec4(encodeTreeNormal(normalize(vTreeMaterialNormal)), encodeTreeBend(vCaptureBend));
        outTreeId = vCaptureId;
      #endif
    #endif
  }
`;

const FAR_VERTEX = /* glsl */ `
  attribute vec4 aTree; // local XZ, height, crown width
  attribute vec3 aFade; // stable roll, unused, ground-cache texel index
  uniform vec3 uLightDir;
  uniform float uTreeWindTime;
  uniform vec4 uTreeSize[${BIOMES.length * TREE_SLOTS}];
  uniform vec4 uTreeWind[${BIOMES.length}];
  varying vec3 vRay;
  varying vec3 vTint;
  varying vec2 vCardUv;
  flat varying float vCardLayerRoll;
  flat varying float vCardView;
  flat varying int vCardAsset;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  ${FOREST_GROUND_LOOKUP}

  void main(){
    vec4 ground = round(texelFetch(uForestGround, forestTexel(int(aFade.z)), 0) * 255.0);
    int tag = max(0, int(ground.a) - 1);
    vec4 size = uTreeSize[tag];
    if (ground.a < 1.0 || size.w <= 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      #include <logdepthbuf_vertex>
      return;
    }
    float floorY = dot(ground.rgb, vec3(65536.0, 256.0, 1.0)) / 1024.0 - 8192.0;
    int biome = tag / ${TREE_SLOTS};
    float treeHeight = aTree.z * size.x;
    float treeWidth = aTree.w * size.y;
    vec3 rootLocal = vec3(aTree.x, floorY, aTree.y);
    vec3 rootWorld = (modelMatrix * vec4(rootLocal, 1.0)).xyz;
    vec3 toEye = cameraPosition - rootWorld;
    vec2 flatEye = toEye.xz;
    float horizontal = length(flatEye);
    vec3 side = horizontal > 0.001 ? normalize(vec3(flatEye.y, 0.0, -flatEye.x))
      : normalize(vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]));
    float angle = 38.0 * aTree.z;
    mat2 turn = mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
    vec3 local;
    float crownY = 0.84 * treeHeight;
    float crownRise = toEye.y - crownY;
    float overhead = crownRise / max(length(vec2(horizontal, crownRise)), 0.001);
    // High-altitude views see vertical billboards nearly edge-on. Use the
    // baked crown exactly like the near cards so distant forested ridges keep
    // their canopy instead of turning into bare terrain.
    if (smoothstep(0.49, 0.83, overhead) > fract(aTree.z * 333.913)) {
      vCardView = 8.0;
      vec2 crownXZ = turn * ((uv - 0.5) * vec2(${TREE_CARD_WIDTH}, -${TREE_CARD_WIDTH}) * treeWidth);
      local = rootLocal + vec3(crownXZ.x, crownY, crownXZ.y);
    } else {
      local = rootLocal + side * position.x * treeWidth + vec3(0.0, position.y * treeHeight, 0.0);
      vCardView = horizontal > 0.001 ? mod(atan(flatEye.x, flatEye.y) * (4.0 / PI) + 8.0, 8.0) : 0.0;
    }
    // One shared, low-frequency sway. Far cards deliberately skip per-tree
    // normal/shear reconstruction; the motion is below a few pixels there.
    vec4 wind = uTreeWind[biome];
    float phase = dot(rootWorld.xz, wind.xy) * wind.w - uTreeWindTime * 0.78;
    local.xz += wind.xy * (treeHeight * 0.018 * sin(phase));
    vCardAsset = int(size.z);
    vCardUv = uv;
    vCardLayerRoll = fract(aFade.x * 163.79 + 0.37);
    float shade = 0.83 + 0.28 * fract(12.17 * aTree.z);
    vec3 variation = mix(vec3(0.94, 1.02, 0.86), vec3(1.10, 0.98, 0.82), fract(3.14 * aTree.z));
    vTint = variation * shade;
    vec4 view = modelViewMatrix * vec4(local, 1.0);
    vRay = transpose(mat3(viewMatrix)) * view.xyz;
    gl_Position = projectionMatrix * view;
    #include <logdepthbuf_vertex>
  }
`;

const FAR_FRAGMENT = /* glsl */ `
  uniform vec3 uLightDir;
  uniform highp sampler2DArray uTreeAtlas, uTreeAtlasDiagonal;
  varying vec3 vRay;
  varying vec3 vTint;
  varying vec2 vCardUv;
  flat varying float vCardLayerRoll;
  flat varying float vCardView;
  flat varying int vCardAsset;
  out vec4 outColor;
  #include <common>
  #include <logdepthbuf_pars_fragment>
  ${SKY_GLSL}
  ${HAZE_GLSL}
  ${SUN_SHADOW_GLSL}
  ${DISTANCE_LAYER_GLSL}
  bool diagonalView(int view){ return (view & 1) != 0; }
  vec3 cardSampleAt(int view){
    int layers = diagonalView(view) ? ${TREE_CARD_VIEWS} : ${TREE_CARD_LAYERS};
    return vec3(vCardUv, float(vCardAsset * layers + view / 2));
  }
  void main(){
    vec2 dx = dFdx(vCardUv), dy = dFdy(vCardUv);
    float footprint = max(length(dx), length(dy));
    int view = vCardView >= 8.0 ? 8 : int(floor(vCardView + 0.5)) % 8;
    vec3 at = cardSampleAt(view);
    vec4 card = diagonalView(view)
      ? textureGrad(uTreeAtlasDiagonal, at, dx, dy)
      : textureGrad(uTreeAtlas, at, dx, dy);
    float cutoff = ${TREE_CARD_CUTOFF.toFixed(3)};
    if (card.a < cutoff) discard;
    float depth = 1.0 / gl_FragCoord.w;
    if (skipTerrainLayer(depth)) discard;
    float layerCoverage = nearLayerCoverage(depth);
    if (vCardLayerRoll >= layerCoverage) discard;
    #include <logdepthbuf_fragment>
    vec3 rgb = vTint * card.rgb * (0.61 + 0.28 * max(0.0, uLightDir.y));
    // Far cards sit beyond the useful local shadow footprint. Skip the shadow
    // lookup entirely; it is a full-screen texture fetch for a five-pixel tree.
    rgb *= mix(0.19, 0.62, sunDaylight(uLightDir)) * sunAmbient(1.0) + sunDirect(uLightDir) * 0.42;
    vec3 hazed = mix(skyRadiance(normalize(vRay), uLightDir), rgb, hazeVisibility(vRay, cameraPosition.y));
    outColor = linearToOutputTexel(vec4(hazed, 1.0));
  }
`;

const DEPTH_FRAGMENT = /* glsl */ `
  uniform highp sampler2DArray uTreeAtlas, uTreeAtlasDiagonal;
  varying vec2 vCardUv;
  flat varying float vCardView;
  flat varying int vCardAsset;
  flat varying float vCardLayerRoll;
  out vec4 outColor;
  #include <logdepthbuf_pars_fragment>
  ${DISTANCE_LAYER_GLSL}
  const float TREE_VIEW_BLEND_START = 1.0 / 72.0;
  const float TREE_VIEW_BLEND_END = 1.0 / 48.0;
  bool diagonalView(int view){ return (view & 1) != 0; }
  vec3 cardSampleAt(int view){
    int layers = diagonalView(view) ? ${TREE_CARD_VIEWS} : ${TREE_CARD_LAYERS};
    return vec3(vCardUv, float(vCardAsset * layers + view / 2));
  }
  vec4 sampleDepthCard(int view, vec2 dx, vec2 dy){
    vec3 at = cardSampleAt(view);
    return diagonalView(view) ? textureGrad(uTreeAtlasDiagonal, at, dx, dy) : textureGrad(uTreeAtlas, at, dx, dy);
  }
  void main(){
    vec2 dx = dFdx(vCardUv), dy = dFdy(vCardUv);
    float footprint = max(length(dx), length(dy));
    int view = vCardView >= 8.0 ? 8 : int(floor(vCardView + 0.5)) % 8;
    float coverage = 0.0;
    if (vCardView < 8.0 && footprint < TREE_VIEW_BLEND_END) {
      int firstView = int(floor(vCardView));
      int nextView = (firstView + 1) % 8;
      float phase = fract(vCardView);
      float halfWidth = mix(0.50, 0.01, smoothstep(TREE_VIEW_BLEND_START, TREE_VIEW_BLEND_END, footprint));
      float blend = smoothstep(0.5 - halfWidth, 0.5 + halfWidth, phase);
      view = blend < 1.0 ? firstView : nextView;
      vec4 a = sampleDepthCard(firstView, dx, dy);
      vec4 b = sampleDepthCard(nextView, dx, dy);
      coverage = mix(a.a, b.a, blend);
    } else {
      coverage = sampleDepthCard(view, dx, dy).a;
    }
    float cutoff = ${TREE_CARD_CUTOFF.toFixed(3)};
    if (coverage < cutoff) discard;
    float depth = 1.0 / gl_FragCoord.w;
    if (skipTerrainLayer(depth)) discard;
    float layerCoverage = nearLayerCoverage(depth);
    if (vCardLayerRoll >= layerCoverage) discard;
    #include <logdepthbuf_fragment>
    outColor = vec4(1.0);
  }
`;

interface Batch {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  caster: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  capture?: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  trees: THREE.InstancedBufferAttribute;
  fade: THREE.InstancedBufferAttribute;
  count: number;
  dirty: boolean;
}

interface Tile {
  trees: number[]; // world X, world Z, height, crown width (4 per tree)
  band: number;
  rootBlock: number; // persistent texel block; -1 for an empty tile
  x: number;
  z: number;
}

interface CardSpan {
  tile: Tile;
  start: number;
  end: number;
  farStart: number;
  farEnd: number;
  visible: boolean;
}

/** World-anchored trees. Nearby meshes feed SSDM; cards and canopy draw afterward. */
export class Forest {
  private readonly group = new THREE.Group();
  private readonly casters = new THREE.Group();
  private readonly captureGroup = new THREE.Group();
  readonly reliefUniforms = treeReliefUniforms();
  private reliefActive = false;
  private reliefRevision = -1;
  private windRevision = -1;
  private readonly origin = new THREE.Vector2();
  private populated = false;
  private localCardCount = 0;
  private readonly cardSpans: CardSpan[] = [];
  private cardView?: THREE.InstancedBufferGeometry;
  private farView?: THREE.InstancedBufferGeometry;
  private cardViewDirty = true;
  private cardViewRevision = -1;
  private farCards?: Batch;
  private readonly cardProjection = new THREE.Matrix4();
  private readonly lastCardProjection = new THREE.Matrix4();
  private readonly cardGuardScale = new THREE.Matrix4().makeScale(0.9, 0.9, 1);
  private readonly cardRay = new THREE.Vector3();
  private readonly cardEye = new THREE.Vector3();
  private readonly cardFrustum = new THREE.Frustum();
  private readonly cardBounds = new THREE.Box3();
  private cardHeight = 0;
  private cardPadding = 0;
  private cardTreeline = 0;
  private readonly eye = new THREE.Vector3();
  private readonly lodEye = new THREE.Vector2();
  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly tiles: Tile[] = [];
  private readonly tileCache = new Map<string, Tile>();
  private rootData = new Float32Array(0);
  private readonly freeRootBlocks: number[] = [];
  private nextRootBlock = 0;
  private layoutParams = '';
  private batches?: [Batch, Batch];
  private atlas?: THREE.CompressedArrayTexture;
  private extraAtlases: THREE.CompressedArrayTexture[] = [];
  private readonly groveBakes = new Map<number, { key: string; patches: ReturnType<typeof bakeGrove>[] }>();
  private groveAtlases: THREE.CompressedArrayTexture[] = [];
  private groveRevision = -1;
  private nearBatches: Batch[] = [];
  private treeAssets = new Map<string, ReturnType<typeof this.bakeAsset>>();
  private assetKey = '';
  private appearanceRevision = -1;
  private shadowAppearanceKey = '';
  private cache?: ForestGroundCache;
  private cacheDirty = true;
  private plantingSettingsRevision = -1;
  private plantingKey = '';
  private cacheElevationRevision = -1;
  private scale = 1;
  private layoutKey = '';
  private meshPackingKey = '';
  private meshDepthBound = 0;
  private wasEnabled = false;
  private readonly depthGroup = new THREE.Group();
  private readonly depthBase = buildTreeCard();
  private readonly depthCard: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;

  constructor(private readonly settings: Settings, private readonly terrain: Terrain,
              textures: ReturnType<typeof createTreeReliefTextures>) {
    this.uniforms = { ...terrain.surfaceUniforms(), ...this.reliefUniforms,
      uBarkReliefTexture: { value: textures.bark }, uLeafReliefTexture: { value: textures.leaf },
      uLeafReliefTexture2: { value: textures.leaf2 }, uLeafReliefTexture3: { value: textures.leaf3 },
      uElevationRings: { value: terrain.elevationRings }, uForestGround: { value: null },
      uTreeLodEye: { value: this.eye }, uTreeLodScale: { value: 1 / MESH_REFERENCE_SIZE },
      uTreeWindTime: { value: 0 }, uTreeWind: { value: BIOMES.map(() => new THREE.Vector4()) },
      uTreeWindMotion: { value: BIOMES.map(() => new THREE.Vector2()) },
      uTreeMeshExtent: { value: Array.from({ length: BIOMES.length * TREE_SLOTS }, () => new THREE.Vector2(1, 1)) } };
    this.depthCard = new THREE.Mesh(this.depthBase, new THREE.ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: DEPTH_FRAGMENT, uniforms: this.uniforms, glslVersion: THREE.GLSL3,
      defines: { FOREST_CARD: 1 }, colorWrite: false, depthWrite: true, depthTest: true, side: THREE.FrontSide,
    }));
    this.depthCard.frustumCulled = false;
    this.depthGroup.add(this.depthCard);
  }

  get stats() {
    const [mesh, cards] = this.batches ?? [];
    return this.wasEnabled ? { mesh: mesh?.count ?? 0, cards: (cards?.count ?? 0) + (this.farCards?.count ?? 0) }
      : { mesh: 0, cards: 0 };
  }

  get shadowSceneKey(): string {
    return this.wasEnabled ? `${this.plantingKey}:${this.layoutParams}:${this.shadowAppearanceKey}` : '';
  }

  private updatePlantingKey(): void {
    if (this.plantingSettingsRevision === this.settings.revision) return;
    this.plantingSettingsRevision = this.settings.revision;
    const u = this.uniforms;
    const profiles = ['uForestProfiles', 'uBiomeSnow', 'uBiomeSurface', 'uTreeRules'].flatMap((key) =>
      u[key].value.flatMap((profile: THREE.Vector2 | THREE.Vector3 | THREE.Vector4) => profile.toArray()));
    const key = [elevationKey(u), u.uHorizonTerrain.value, u.uAlpineRock.value, u.uBiomeScale.value, u.uFallbackBiome.value,
      ...(u.uWaterLayout.value.x > 0 ? u.uSandWidths.value.toArray() : []),
      ...u.uBiomeClimateMasks.value, ...u.uForestFloor.value, ...profiles].join(':');
    this.cacheDirty ||= key !== this.plantingKey;
    this.plantingKey = key;
  }

  private bakeAsset(shape: TreeShape) {
    const tree = buildTreeMesh(shape);
    const views = Array.from({ length: 2 * TREE_CARD_VIEWS }, (_, i) => bakeTreeCard(tree, i * Math.PI / TREE_CARD_VIEWS));
    const vertices = tree.getAttribute('position');
    let height = 0, radius = 0;
    for (let i = 0; i < vertices.count; i++) {
      height = Math.max(height, vertices.getY(i));
      radius = Math.max(radius, Math.hypot(vertices.getX(i), vertices.getZ(i)));
    }
    return { tree, views, crown: bakeTreeCard(tree, 0, true), height, diameter: 2 * radius };
  }

  private disposeAsset({ tree, views, crown }: ReturnType<typeof this.bakeAsset>): void {
    tree.dispose();
    for (const { albedo, normal } of [...views, crown]) { albedo.dispose(); normal.dispose(); }
  }

  private disposeBatch({ mesh, caster, capture }: Batch): void {
    this.group.remove(mesh);
    this.casters.remove(caster);
    if (capture) { this.captureGroup.remove(capture); capture.material.dispose(); }
    mesh.geometry.dispose(); mesh.material.dispose(); caster.material.dispose();
  }

  private syncRelief(): void {
    if (this.reliefRevision === this.settings.revision) return;
    this.reliefRevision = this.settings.revision;
    const profiles = this.reliefUniforms.uTreeRelief.value;
    for (let biome = 0; biome < BIOMES.length; biome++) {
      for (let slot = 0; slot < TREE_SLOTS; slot++) {
        const read = (field: 'LeafRelief' | 'BarkRelief' | 'ReliefDensity' | 'ReliefShading') => this.settings.treeValue(biome, slot, field);
        profiles[biome * TREE_SLOTS + slot].set(read('LeafRelief'), read('BarkRelief'), read('ReliefDensity'), read('ReliefShading'));
      }
    }
  }

  private syncWind(time: number): void {
    this.uniforms.uTreeWindTime.value = time;
    if (this.windRevision === this.settings.revision) return;
    this.windRevision = this.settings.revision;
    for (let biome = 0; biome < BIOMES.length; biome++) {
      const get = (key: string, fallback: number) => this.settings.get(biomeSettingKey(biome, key), fallback);
      const angle = THREE.MathUtils.degToRad(get('windDirection', 65));
      const speed = get('windSpeed', 0), spatialRate = 2 * Math.PI / get('windGustScale', 23);
      const strength = 0.11 * (speed / (speed + 14)) / Math.sqrt(get('windStiffness', 1));
      this.uniforms.uTreeWind.value[biome].set(Math.sin(angle), Math.cos(angle), get('windGust', 0.75), spatialRate);
      this.uniforms.uTreeWindMotion.value[biome].set(strength, spatialRate * speed * 0.78);
    }
  }

  meshesReach(depth: number): boolean { return depth < this.meshDepthBound; }

  get hasSsdmCapture(): boolean { return this.wasEnabled && this.terrain.ready && (this.batches?.[0].count ?? 0) > 0; }
  get hasSsdmRelief(): boolean { return this.hasSsdmCapture && this.reliefActive; }
  get treeWind(): THREE.Vector4[] { return this.uniforms.uTreeWind.value; }

  private syncAssets(): void {
    if (this.appearanceRevision === this.settings.revision) return;
    this.appearanceRevision = this.settings.revision;
    const sizes: THREE.Vector4[] = this.uniforms.uTreeSize.value;
    const rules: THREE.Vector4[] = this.uniforms.uTreeRules.value;
    const shapes = new Map<string, { index: number; shape: TreeShape }>();
    this.settings.biomes.forEach(({ active }, biome) => {
      for (let slot = 0; slot < TREE_SLOTS; slot++) {
        const tag = biome * TREE_SLOTS + slot;
        if (!active || rules[tag].x <= 0) continue;
        const shape = this.settings.treeShape(biome, slot);
        const key = JSON.stringify(shape);
        if (!shapes.has(key)) shapes.set(key, { index: shapes.size, shape });
        sizes[tag].z = shapes.get(key)!.index;
      }
    });
    const key = [...shapes.keys()].join('|');
    this.shadowAppearanceKey = `${key}:${sizes.map(({ x, y, z }) => `${x},${y},${z}`).join(':')}`;
    this.uniforms.uTreeCardsReady.value = Number(shapes.size > 0);
    if (!shapes.size || key === this.assetKey) return;
    this.assetKey = key;
    const assets = new Map([...shapes].map(([id, { shape }]) => [id, this.treeAssets.get(id) ?? this.bakeAsset(shape)]));
    for (const [id, asset] of this.treeAssets) if (!assets.has(id)) this.disposeAsset(asset);
    this.treeAssets = assets;
    this.atlas?.dispose();
    this.extraAtlases.forEach((atlas) => atlas.dispose());
    const entries = [...assets.values()];
    const average = new THREE.Color();
    entries.forEach(({ crown, height, diameter }, i) => {
      this.uniforms.uTreeCrown.value[i].set(crown.area, crown.radius);
      this.uniforms.uTreeMeshExtent.value[i].set(height, diameter);
      const levels = crown.albedo.mipmaps;
      const rgb = levels[levels.length - 1].data;
      average.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);
      this.uniforms.uTreeCanopy.value[i].set(average.r, average.g, average.b, height);
    });
    const cardinal = entries.flatMap(({ views, crown }) => [...views.filter((_, i) => i % 2 === 0), crown]);
    const diagonal = entries.flatMap(({ views }) => views.filter((_, i) => i % 2 !== 0));
    this.atlas = packTreeCards(cardinal.map(({ albedo }) => albedo));
    this.extraAtlases = [packTreeCards(diagonal.map(({ albedo }) => albedo)),
      packTreeCards(cardinal.map(({ normal }) => normal)), packTreeCards(diagonal.map(({ normal }) => normal))];
    this.uniforms.uTreeAtlas.value = this.atlas;
    ['uTreeAtlasDiagonal', 'uTreeNormals', 'uTreeNormalsDiagonal'].forEach((name, i) => { this.uniforms[name].value = this.extraAtlases[i]; });

    this.nearBatches.forEach((batch) => this.disposeBatch(batch));
    this.nearBatches = [];
    // Share near root buffers; the vertex shader rejects other profiles via
    // the cached biome/slot tag and the current slot-to-asset mapping.
    for (const { tree } of assets.values()) {
      this.nearBatches.push(this.batch(tree, capacity(BAND_ENDS[0], BANDS[0].step), 'FOREST_MESH', this.nearBatches.length, this.nearBatches[0]));
    }
    const cards = this.batches?.[1] ?? this.batch(buildTreeCard(), TREE_CAPACITY, 'FOREST_CARD');
    this.farCards ??= this.batch(buildTreeCard(), TREE_CAPACITY, 'FOREST_CARD', 0, undefined,
      { vertexShader: FAR_VERTEX, fragmentShader: FAR_FRAGMENT });
    this.batches = [this.nearBatches[0], cards];
    this.populated = false;
    if (!this.cache) {
      this.cache = new ForestGroundCache(this.uniforms);
      this.uniforms.uForestGround.value = this.cache.target.texture;
    }
  }

  private syncGroves(): void {
    if (this.groveRevision === this.settings.revision) return;
    this.groveRevision = this.settings.revision;
    const assets = [...this.treeAssets.entries()];
    const sizes: THREE.Vector4[] = this.uniforms.uTreeSize.value;
    const rules: THREE.Vector4[] = this.uniforms.uTreeRules.value;
    let dirty = false;
    this.settings.biomes.forEach(({ active }, biome) => {
      const trees: (GroveTree & { id: string })[] = [];
      if (active) for (let slot = 0; slot < TREE_SLOTS; slot++) {
        const i = biome * TREE_SLOTS + slot, size = sizes[i], rule = rules[i];
        if (rule.x <= 0 || size.w <= 0 || !assets[size.z]) continue;
        const [id, asset] = assets[size.z];
        trees.push({ id, tree: asset.tree, radius: asset.diameter * 0.5,
          heightScale: size.x, widthScale: size.y, weight: rule.x });
      }
      const key = JSON.stringify(trees.map(t => [t.id, t.heightScale, t.widthScale, t.weight / trees[0].weight]));
      const old = this.groveBakes.get(biome);
      if (old?.key === key || (!old && trees.length === 0)) return;
      dirty = true;
      if (old) this.disposeGroves(old.patches);
      if (!trees.length) this.groveBakes.delete(biome);
      else this.groveBakes.set(biome, { key, patches: Array.from({ length: GROVE_VARIANTS }, (_, i) =>
        bakeGrove(trees, 4141 + biome * 101 + i * 601)) });
    });
    if (!dirty) return;
    const layers: number[] = this.uniforms.uGroveLayer.value;
    const stats: THREE.Vector4[] = this.uniforms.uGroveStats.value;
    layers.fill(-1);
    const patches: ReturnType<typeof bakeGrove>[] = [];
    for (const [biome, entry] of this.groveBakes) {
      layers[biome] = patches.length;
      for (const patch of entry.patches) {
        stats[patches.length].set(patch.mean.r, patch.mean.g, patch.mean.b, patch.coverage);
        patches.push(patch);
      }
    }
    this.groveAtlases.forEach(atlas => atlas.dispose());
    this.groveAtlases = patches.length ? [packTreeCards(patches.map(p => p.albedo)), packTreeCards(patches.map(p => p.normal))] : [];
    for (const atlas of this.groveAtlases) {
      atlas.wrapS = atlas.wrapT = THREE.RepeatWrapping;
      atlas.anisotropy = 4;
      atlas.needsUpdate = true;
    }
    this.uniforms.uGroveAlbedo.value = this.groveAtlases[0] ?? null;
    this.uniforms.uGroveNormals.value = this.groveAtlases[1] ?? null;
  }

  private disposeGroves(patches: ReturnType<typeof bakeGrove>[]): void {
    for (const { albedo, normal } of patches) { albedo.dispose(); normal.dispose(); }
  }

  private batch(base: THREE.BufferGeometry, capacity: number, mode: string, type = 0, shared?: Batch,
                shaders?: { vertexShader: string; fragmentShader: string }): Batch {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = base.index;
    for (const [key, attrib] of Object.entries(base.attributes)) geometry.setAttribute(key, attrib);
    const trees = shared?.trees ?? new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
    const fade = shared?.fade ?? new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aTree', trees);
    geometry.setAttribute('aFade', fade);
    geometry.instanceCount = 0;
    const material = new THREE.ShaderMaterial({
      vertexShader: shaders?.vertexShader ?? VERTEX, fragmentShader: shaders?.fragmentShader ?? FRAGMENT,
      uniforms: this.uniforms, glslVersion: THREE.GLSL3,
      vertexColors: mode === 'FOREST_MESH', side: THREE.FrontSide,
      defines: shaders ? {} : { [mode]: 1, TREE_MESH_TYPE: type },
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    this.group.add(mesh);
    const caster = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms, glslVersion: THREE.GLSL3,
      vertexColors: mode === 'FOREST_MESH', side: THREE.DoubleSide, colorWrite: false,
      defines: { [mode]: 1, FOREST_SHADOW: 1, TREE_MESH_TYPE: type },
    }));
    caster.frustumCulled = false;
    this.casters.add(caster);
    let capture: Batch['capture'];
    if (mode === 'FOREST_MESH') {
      capture = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
        vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms, glslVersion: THREE.GLSL3,
        vertexColors: true, defines: { FOREST_MESH: 1, FOREST_CAPTURE: 1, TREE_MESH_TYPE: type },
      }));
      capture.frustumCulled = false;
      this.captureGroup.add(capture);
    }
    return { mesh, caster, capture, trees, fade, count: 0, dirty: false };
  }

  private layout(x: number, z: number, density: number, range: number, seed: number): void {
    this.origin.set(x, z);
    this.group.position.set(x, 0, z);
    this.casters.position.copy(this.group.position);
    this.captureGroup.position.copy(this.group.position);
    const params = `${density}:${range}:${seed}`;
    if (params !== this.layoutParams) {
      this.layoutParams = params;
      this.tileCache.clear();
      this.freeRootBlocks.length = 0;
      this.nextRootBlock = 0;
    }
    this.tiles.length = 0;
    const required = new Set<string>();
    const updatedBlocks: number[] = [];
    for (const [band, { step }] of BANDS.entries()) {
      const inner = band === 0 ? 0 : BANDS[band - 1].radius;
      if (range <= inner) break;
      const packOuter = Math.min(range, BAND_ENDS[band]) + ORIGIN_STEP;
      const edge = 4 * step;
      const stride = step / TREE_SITE_SPACING;
      const innerPad = Math.max(0, inner - ORIGIN_STEP);
      const minX = Math.floor((x - packOuter) / edge), maxX = Math.ceil((x + packOuter) / edge);
      const minZ = Math.floor((z - packOuter) / edge), maxZ = Math.ceil((z + packOuter) / edge);
      for (let j = minZ; j < maxZ; j++) {
        for (let i = minX; i < maxX; i++) {
          const tx = i * edge, tz = j * edge;
          const dx = tx + edge * 0.5 - x, dz = tz + edge * 0.5 - z;
          if (Math.hypot(Math.abs(dx) + edge * 0.5, Math.abs(dz) + edge * 0.5) < innerPad ||
              Math.hypot(Math.max(0, Math.abs(dx) - edge * 0.5), Math.max(0, Math.abs(dz) - edge * 0.5)) > packOuter) continue;
          const key = `${band}:${i}:${j}`;
          required.add(key);
          let tile = this.tileCache.get(key);
          if (!tile) {
            const trees: number[] = [], tileRoots: number[] = [];
            const threshold = 0.68 - 0.45 * density, probability = treeSiteProbability(density);
            for (let v = 0; v < 4; v++) {
              for (let u = 0; u < 4; u++) {
                const col = i * 4 + u, row = j * 4 + v;
                // Pick a representative *real* site from this group, not a
                // fresh origin that could straddle a clearing or rock face.
                const baseCol = col * stride + Math.floor(stride * random(col, row, seed + 2393));
                const baseRow = row * stride + Math.floor(stride * random(col, row, seed + 2539));
                // Grove value and threshold are shared by every representative
                // in this planting cell; only the site itself varies.
                const cx = (baseCol + 0.5) * TREE_SITE_SPACING, cz = (baseRow + 0.5) * TREE_SITE_SPACING;
                // Match the shell's domain warp. A straight grove contour reads
                // as a planted row of trunks along the clearing edge.
                const wx = 24 * (groves(cx, cz, seed + 997, 23) - 0.5);
                const wz = 24 * (groves(cx, cz, seed + 1031, 23) - 0.5);
                const broad = groves(cx + wx, cz + wz, seed + 200, 510);
                const local = groves(cx + wx, cz + wz, seed + 241, 97);
                const clump = 0.66 * broad + 0.34 * local + 0.07 * (groves(cx, cz, seed + 1223, 7) - 0.5);
                const edge = Math.min(1, Math.max(0, (clump - threshold + 0.06) / 0.12));
                const eased = edge * edge * (3 - 2 * edge);
                if (random(baseCol, baseRow, seed + 4001) > eased) continue;
                const chance = random(baseCol, baseRow, seed + 107);
                if (chance > probability) continue;
                const rand = random(baseCol, baseRow, seed + 2701);
                // Keep the same full-cell jitter as treeAtCell. Integer
                // jitter was not uniform and left an empty border on every
                // cell edge, which read as a faint 8 m lattice.
                const rx = baseCol * TREE_SITE_SPACING + TREE_SITE_SPACING * rand;
                const rz = baseRow * TREE_SITE_SPACING + TREE_SITE_SPACING * random(baseCol, baseRow, seed + 3115);
                // Cache whole tiles: clipping roots to the current window
                // would leave partial tiles cached after the camera moves.
                const height = TREE_MIN_HEIGHT + rand * TREE_HEIGHT_RANDOM + broad * TREE_HEIGHT_GROVE;
                const width = height * (TREE_WIDTH_BASE + TREE_WIDTH_GROVE * clump + TREE_WIDTH_RANDOM * random(baseCol, baseRow, seed + 889));
                trees.push(rx, rz, height, width);
                tileRoots.push(rx, rz, clump, chance);
              }
            }
            // A stable block keeps every surviving root's cache texel fixed;
            // regenerated edge tiles only overwrite their own block.
            const block = trees.length ? (this.freeRootBlocks.pop() ?? this.nextRootBlock++) : -1;
            if (block < 0) {
              this.tileCache.set(key, { trees, band, rootBlock: -1, x: tx, z: tz });
              continue;
            }
            updatedBlocks.push(block);
            const base = block * ROOT_BLOCK;
            const needed = (base + ROOT_BLOCK) * 4;
            if (this.rootData.length < needed) {
              const grown = new Float32Array(Math.max(needed, this.rootData.length * 2, 1024 * ROOT_BLOCK * 4));
              grown.set(this.rootData);
              this.rootData = grown;
            }
            // Clear the whole block: a recycled block may be larger than this
            // tile's root list, and stale texels would plant ghost trees.
            this.rootData.fill(0, base * 4, (base + ROOT_BLOCK) * 4);
            for (let r = 0; r < tileRoots.length; r++) this.rootData[base * 4 + r] = tileRoots[r];
            tile = { trees, band, rootBlock: block, x: tx, z: tz };
            this.tileCache.set(key, tile);
          }
          if (!tile.trees.length) continue;
          this.tiles.push(tile);
        }
      }
    }
    // Drop tiles that left the range and recycle their cache blocks.
    for (const [key, tile] of this.tileCache) {
      if (required.has(key)) continue;
      if (tile.rootBlock >= 0) this.freeRootBlocks.push(tile.rootBlock);
      this.tileCache.delete(key);
    }
    this.cache!.setRoots(this.rootData, this.nextRootBlock * ROOT_BLOCK, updatedBlocks);
  }

  private populate(batches: [Batch, Batch], heightFactor: number, widthFactor: number, seed: number, range: number): void {
    const farCards = this.farCards;
    for (const b of [batches[0], batches[1], ...(farCards ? [farCards] : [])]) { b.count = 0; b.dirty = false; }
    const { x: eyeX, y: eyeZ } = this.lodEye;
    const shortenHandoff = range < GROVE_CARD_END;
    const groveStart = groveFadeStart(range);
    this.localCardCount = 0;
    let cardSpanCount = 0;
    this.cardViewDirty = true;
    for (const tile of this.tiles) {
      const cardStart = batches[1].count;
      const farStart = farCards?.count ?? 0;
      const { trees, band } = tile;
      const cardCut = Math.min(range, BAND_ENDS[band]);
      const cardFlag = band === 0 ? 1 : band === 1 ? 0 : -1;
      for (let i = 0; i < trees.length; i += 4) {
        const wx = trees[i], wz = trees[i + 1];
        const dx = wx - eyeX, dz = wz - eyeZ;
        const distanceSq = dx * dx + dz * dz;
        if (distanceSq > cardCut * cardCut) continue;
        const d = Math.sqrt(distanceSq);
        const lx = wx - this.origin.x, lz = wz - this.origin.y;
        const id = tile.rootBlock * ROOT_BLOCK + i / 4;
        // Cache slots are recycled as the camera moves. LOD randomness must
        // come from the planting cell, not the slot (allocated in rows).
        const stable = random(Math.floor(wx / TREE_SITE_SPACING), Math.floor(wz / TREE_SITE_SPACING), seed + 5209);
        // Use the same roll on both sides of a handoff. Even if two tiers
        // pick the same world site it is never drawn twice at the seam.
        if (stable < bandFade(d, band)) continue;
        if (band > 0 && stable >= bandFade(d, band - 1)) continue;
        // Low terrain ranges truncate one of the intermediate bands. Roll
        // independently of the band handoff so the joined density fades once.
        if (shortenHandoff && d > groveStart && random(Math.floor(wx / TREE_SITE_SPACING),
          Math.floor(wz / TREE_SITE_SPACING), seed + 5309) < THREE.MathUtils.smoothstep(d, groveStart, range)) continue;
        // Thin far impostors before they reach the vertex/fragment pipeline.
        // The roll is stable per world cell, so cards do not flicker while the
        // camera moves and the remaining trees keep their exact positions.
        const densityStart = band === 0 ? CARD_NEAR_START : CARD_FAR_START;
        const densityEnd = band === 0 ? BANDS[0].radius : range;
        const minDensity = band === 0 ? CARD_NEAR_DENSITY : CARD_FAR_DENSITY;
        const farDensity = THREE.MathUtils.lerp(1, minDensity,
          THREE.MathUtils.smoothstep(d, densityStart, densityEnd));
        if (farDensity < 1 && random(Math.floor(wx / TREE_SITE_SPACING),
          Math.floor(wz / TREE_SITE_SPACING), seed + 6101) > farDensity) continue;
        const height = trees[i + 2], width = trees[i + 3];
        // The CPU only knows a root's base size, not its planted profile.
        // Submit potential meshes with the widest scale and ground-level
        // altitude; the vertex shader makes the real 3D decision. This keeps
        // camera height and adaptive resolution out of the repack key.
        const reach = MESH_REACH_MAX * Math.max(height * heightFactor, width * widthFactor);
        const minHorizontal = Math.max(0, d - LOD_PACK_PADDING);
        const meshCandidate = band === 0 && minHorizontal <= reach;
        if (meshCandidate) this.push(batches[0], lx, lz, height, width, id, stable, 1);
        // Keep all cards in the shared batch. The far batch's separate
        // billboard path is retired here; the main card path carries the
        // distance-tier lighting, hard cutout and no-shadow far path.
        this.push(batches[1], lx, lz, height, width, id, stable, cardFlag);
      }
      const end = batches[1].count, farEnd = farCards?.count ?? 0;
      if (band === 0) this.localCardCount = end;
      if (end > cardStart || farEnd > farStart) {
        const index = cardSpanCount++;
        const span = this.cardSpans[index] ??= { tile, start: 0, end: 0, farStart: 0, farEnd: 0, visible: false };
        span.tile = tile; span.start = cardStart; span.end = end;
        span.farStart = farStart; span.farEnd = farEnd;
      }
    }
    this.cardSpans.length = cardSpanCount;
    for (const b of [batches[0], batches[1], ...(farCards ? [farCards] : [])]) {
      b.mesh.geometry.instanceCount = b.count;
      b.mesh.visible = b.count > 0;
      if (b.dirty) {
        for (const attribute of [b.trees, b.fade]) {
          const count = Math.max(attribute.itemSize * b.count, attribute.updateRanges[0]?.count ?? 0);
          attribute.clearUpdateRanges();
          attribute.addUpdateRange(0, count);
          attribute.needsUpdate = true;
        }
      }
    }
  }

  private push(b: Batch, x: number, z: number, height: number, width: number, id: number, roll: number, candidate: number): void {
    if (b.count >= b.trees.count) return;
    const offset = 4 * b.count, fadeIndex = 3 * b.count++;
    const data = b.trees.array, fade = b.fade.array;
    const fx = Math.fround(x), fz = Math.fround(z);
    const fh = Math.fround(height), fw = Math.fround(width);
    if (data[offset] !== fx || data[offset + 1] !== fz || data[offset + 2] !== fh || data[offset + 3] !== fw) {
      data[offset] = fx; data[offset + 1] = fz; data[offset + 2] = fh; data[offset + 3] = fw;
      b.dirty = true;
    }
    if (fade[fadeIndex] !== roll || fade[fadeIndex + 1] !== candidate || fade[fadeIndex + 2] !== id) {
      fade[fadeIndex] = roll; fade[fadeIndex + 1] = candidate; fade[fadeIndex + 2] = id; b.dirty = true;
    }
  }

  prepare(camera: THREE.PerspectiveCamera, viewportHeight: number, drawHeight: number, windTime = 0): void {
    const projectionScale = camera.projectionMatrix.elements[5];
    const displayPixelsPerRadian = viewportHeight * projectionScale;
    const rasterPixelsPerRadian = drawHeight * projectionScale;
    // Adapt triangle cost, not planting density: every mesh candidate has a
    // card at the same root. The fixed world bands never see this scale.
    this.scale = THREE.MathUtils.clamp(Math.round(rasterPixelsPerRadian / (720 * Math.sqrt(3)) * 10) / 10, 0.5, SCALE_MAX);
    // Keep canopy coverage stable under internal scaling; filter only the
    // baked material at its raster footprint.
    this.uniforms.uCanopyPixelFactor.value = Math.max(0.0016, 2 / Math.max(1, displayPixelsPerRadian));
    this.uniforms.uCanopyRasterFactor.value = 2 / Math.max(1, rasterPixelsPerRadian);
    this.uniforms.uTreeLodScale.value = this.scale / MESH_REFERENCE_SIZE;
    // Bake the cards before the terrain pass so the raised canopy can sample
    // the same tree textures on its very first frame.
    if (this.settings.get('forestEnabled') > 0) {
      this.syncAssets();
      this.syncGroves();
      this.syncRelief();
      this.syncWind(windTime);
    }
    // The shell starts at a fixed world distance, independent of render range;
    // fade it in away from that inner edge.
    this.uniforms.uForestHorizon.value.set(CANOPY_START_DISTANCE, CANOPY_START_DISTANCE + 80);
    // Fade per-site crown queries into the inexpensive grove bake well
    // before the last sparse cards disappear from the silhouette.
    const reach = individualReach(this.settings);
    this.uniforms.uGroveHandoff.value.set(Math.min(CANOPY_START_DISTANCE + 80, reach * 0.8), Math.min(1050, reach));
  }

  update(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
    let density = 0, treeline = 0, heightFactor = 0, widthFactor = 0;
    let cardHeightFactor = 0, cardWidthFactor = 0;
    this.reliefActive = false;
    const activeAssets = new Set<number>();
    if (this.settings.get('forestEnabled') > 0) {
      const profiles: THREE.Vector3[] = this.uniforms.uForestProfiles.value;
      const rules: THREE.Vector4[] = this.uniforms.uTreeRules.value;
      const sizes: THREE.Vector4[] = this.uniforms.uTreeSize.value;
      const extents: THREE.Vector2[] = this.uniforms.uTreeMeshExtent.value;
      const biomeRegions = this.settings.get('biomesEnabled', 1) > 0;
      this.settings.biomes.forEach(({ active }, i) => {
        if (!active || (!biomeRegions && i !== this.settings.fallbackBiome) || profiles[i].x <= 0) return;
        let planted = false;
        for (let slot = 0; slot < TREE_SLOTS; slot++) {
          const tag = i * TREE_SLOTS + slot;
          if (rules[tag].x <= 0) continue;
          planted = true;
          const size = sizes[tag], extent = extents[size.z];
          const relief = this.reliefUniforms.uTreeRelief.value[tag];
          this.reliefActive ||= relief.y > 0 || (size.w > 0 && relief.x > 0);
          activeAssets.add(size.z);
          heightFactor = Math.max(heightFactor, size.x * extent.x);
          widthFactor = Math.max(widthFactor, size.y * extent.y);
          cardHeightFactor = Math.max(cardHeightFactor, size.x);
          cardWidthFactor = Math.max(cardWidthFactor, size.y);
        }
        if (!planted) return;
        density = Math.max(density, profiles[i].x);
        treeline = Math.max(treeline, profiles[i].z);
      });
    }
    const enabled = density > 0;
    const reenabled = enabled && !this.wasEnabled;
    this.wasEnabled = enabled;
    this.terrain.canopy.visible = enabled;
    if (!enabled || !this.terrain.ready || !this.batches) return;
    const batches = this.batches;
    camera.updateWorldMatrix(true, false);
    this.eye.setFromMatrixPosition(camera.matrixWorld);
    const x = Math.round(this.eye.x / ORIGIN_STEP) * ORIGIN_STEP;
    const z = Math.round(this.eye.z / ORIGIN_STEP) * ORIGIN_STEP;
    const range = individualReach(this.settings);
    const seed = this.settings.get('terrainSeed');
    const baseHeight = TREE_MIN_HEIGHT + TREE_HEIGHT_RANDOM + TREE_HEIGHT_GROVE;
    const baseWidth = baseHeight * (TREE_WIDTH_BASE + TREE_WIDTH_GROVE * 1.04 + TREE_WIDTH_RANDOM);
    // Bound projected mesh depths by the largest LOD handoff plus its extent.
    // The far color pass normally doesn't need to submit meshes at all.
    this.meshDepthBound = Math.max(baseHeight * heightFactor, baseWidth * widthFactor)
      * (MESH_FADE_END * this.scale / MESH_REFERENCE_SIZE + 1.5);
    this.cardHeight = baseHeight * cardHeightFactor;
    // A top bake rotates a square about the root. Add its full diagonal
    // radius and the maximum side-card wind shear (10% at height 1.38).
    this.cardPadding = TREE_CARD_WIDTH * Math.SQRT1_2 * baseWidth * cardWidthFactor + 0.1 * TREE_CARD_TOP * this.cardHeight + 1;
    this.cardTreeline = treeline;
    const key = `${x}:${z}:${density}:${range}:${seed}`;
    const moved = key !== this.layoutKey;
    if (moved) { this.layoutKey = key; this.layout(x, z, density, range, seed); }
    const lx = Math.round(this.eye.x / LOD_PACK_STEP) * LOD_PACK_STEP;
    const lz = Math.round(this.eye.z / LOD_PACK_STEP) * LOD_PACK_STEP;
    // Card packing depends on the camera cell and tree-size settings only.
    // Camera height and adaptive resolution stay out of the key: the vertex
    // shader makes the final mesh/card decision from the current eye.
    const packingKey = `${lx}:${lz}:${heightFactor}:${widthFactor}`;
    if (moved || reenabled || packingKey !== this.meshPackingKey || !this.populated) {
      this.meshPackingKey = packingKey;
      this.lodEye.set(lx, lz);
      this.populated = true;
      this.populate(batches, heightFactor, widthFactor, seed, range);
    }
    for (const [type, batch] of this.nearBatches.entries()) {
      batch.mesh.geometry.instanceCount = batches[0].count;
      batch.capture!.visible = batch.mesh.visible = batch.caster.visible = batches[0].count > 0 && activeAssets.has(type);
    }
    if (!batches.some((b) => b.count > 0)) return;
    this.updatePlantingKey();
    if (this.cacheDirty || this.cache!.hasChangedRoots || this.cacheElevationRevision !== this.terrain.elevationRevision) {
      this.cache!.refresh(renderer, this.cacheDirty);
      this.cacheDirty = false;
      this.cacheElevationRevision = this.terrain.elevationRevision;
    }
  }

  renderShadow(renderer: THREE.WebGLRenderer, light: THREE.Camera): void {
    if (!this.wasEnabled || !this.batches) return;
    // Local cards are packed first. Don't submit thousands of horizon
    // impostors to the small local shadow cascade.
    const cards = this.batches[1];
    cards.caster.geometry.instanceCount = this.localCardCount;
    try { renderer.render(this.casters, light); }
    finally { cards.caster.geometry.instanceCount = cards.count; }
  }

  renderCapture(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
    if (this.hasSsdmCapture) renderer.render(this.captureGroup, camera);
  }

  private insideCardGuard(camera: THREE.PerspectiveCamera): boolean {
    // A perspective frustum fits in the guard cone if its eye and all four
    // corner rays fit. This avoids rescanning the tiles on small camera moves.
    this.cardEye.setFromMatrixPosition(camera.matrixWorld);
    if (!this.cardFrustum.containsPoint(this.cardEye)) return false;
    for (let y = -1; y <= 1; y += 2) for (let x = -1; x <= 1; x += 2) {
      const ray = this.cardRay.set(x, y, 0).applyMatrix4(camera.projectionMatrixInverse).transformDirection(camera.matrixWorld);
      for (let i = 0; i < 4; i++) if (this.cardFrustum.planes[i].normal.dot(ray) < 0) return false;
    }
    return true;
  }

  /** Keep the all-direction batch for shadows and planting. Compact visible
   * tile spans into one camera-only draw, shared by the resolution layers. */
  private visibleCards(camera: THREE.PerspectiveCamera, cards: Batch | undefined, far: boolean,
                       commit: boolean): THREE.InstancedBufferGeometry | undefined {
    if (!cards?.count) return undefined;
    const projection = this.cardProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (!this.cardViewDirty && this.cardViewRevision === this.settings.revision &&
        (projection.equals(this.lastCardProjection) || this.insideCardGuard(camera))) {
      this.lastCardProjection.copy(projection);
      return far ? this.farView : this.cardView;
    }
    this.cardFrustum.setFromProjectionMatrix(projection.premultiply(this.cardGuardScale));
    for (let i = 0; i < 4; i++) this.cardFrustum.planes[i].constant += 8;
    // Near/far clipping can stay on the GPU. The guard only excludes tiles
    // outside the padded side planes, which are independent of draw distance.
    for (let i = 4; i < 6; i++) this.cardFrustum.planes[i].setComponents(0, 0, 0, 1);
    const u = this.uniforms, amplitude = u.uAmplitude.value;
    const baseMax = (1 + (31 / 32) * (1.5 + 0.5 * u.uDetailAmount.value)) * 0.5 * amplitude;
    const mountains = u.uMountainDensity.value > 0 ? u.uMountainHeight.value * (1 + 0.5 * u.uCragStrength.value) : 0;
    const bottom = -0.5 * amplitude + TREE_CARD_BOTTOM * this.cardHeight - 1;
    const top = Math.min(this.cardTreeline, baseMax + mountains) + TREE_CARD_TOP * this.cardHeight + 1;
    const pad = this.cardPadding;
    let current = far ? this.farView : this.cardView;
    let changed = this.cardViewDirty || !current;
    for (const span of this.cardSpans) {
      const { x, z, band } = span.tile, edge = 4 * BANDS[band].step;
      this.cardBounds.min.set(x - pad, bottom, z - pad);
      this.cardBounds.max.set(x + edge + pad, top, z + edge + pad);
      const visible = this.cardFrustum.intersectsBox(this.cardBounds);
      changed ||= visible !== span.visible;
      span.visible = visible;
    }
    if (commit) {
      this.cardViewRevision = this.settings.revision;
      this.lastCardProjection.copy(projection);
      this.cardViewDirty = false;
    }
    if (!changed && current) return current;
    current ??= cards.mesh.geometry.clone();
    if (far) this.farView = current;
    else this.cardView = current;
    (current.getAttribute('aTree') as THREE.InstancedBufferAttribute).setUsage(THREE.DynamicDrawUsage);
    (current.getAttribute('aFade') as THREE.InstancedBufferAttribute).setUsage(THREE.DynamicDrawUsage);
    let count = 0;
    for (const [name, source] of [['aTree', cards.trees], ['aFade', cards.fade]] as const) {
      const target = current.getAttribute(name) as THREE.InstancedBufferAttribute;
      const size = source.itemSize;
      count = 0;
      let start = -1, end = -1;
      const copyRun = () => {
        if (start < 0) return;
        target.array.set(source.array.subarray(start * size, end * size), count * size);
        count += end - start;
      };
      for (const span of this.cardSpans) {
        if (!span.visible) continue;
        const first = far ? span.farStart : span.start, last = far ? span.farEnd : span.end;
        if (last <= first) continue;
        if (first !== end) { copyRun(); start = first; }
        end = last;
      }
      copyRun();
      if (count > 0) {
        target.clearUpdateRanges();
        target.addUpdateRange(0, count * size);
        target.needsUpdate = true;
      }
    }
    current.instanceCount = count;
    return current;
  }

  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, capturedMeshes = false): void {
    if (!this.wasEnabled || !this.terrain.ready) return;
    const autoClear = renderer.autoClear;
    const cardBatch = this.batches?.[1];
    const cards = cardBatch?.mesh;
    const farCards = this.farCards?.mesh;
    if (!cards || !cardBatch) return;
    const original = cards.geometry, farOriginal = farCards?.geometry;
    const farActive = !!farCards && (this.farCards?.count ?? 0) > 0;
    const visible = this.visibleCards(camera, cardBatch, false, !farActive);
    const farVisible = farActive && this.farCards ? this.visibleCards(camera, this.farCards, true, true) : undefined;
    if (visible) cards.geometry = visible;
    if (farCards && farVisible) farCards.geometry = farVisible;
    const prepass = !!visible && this.settings.get('treeDepthPrepass', 1) > 0;
    if (prepass) {
      // Alpha-tested depth prepass. Terrain depth already rejects most of
      // the forest; this rejects overlapping cards before the expensive
      // lighting/normal/leaf-shading path runs.
      this.depthCard.geometry = visible;
      this.depthCard.visible = true;
    }
    renderer.autoClear = false;
    try {
      if (this.terrain.canopy.visible) renderer.render(this.terrain.canopy, camera);
      if (prepass) renderer.render(this.depthGroup, camera);
      cards.material.depthWrite = !prepass;
      if (capturedMeshes && this.batches) {
        // The opaque blit already put the mesh color/depth on screen.
        this.group.updateMatrixWorld();
        renderer.render(this.batches[1].mesh, camera);
        if (farCards) renderer.render(farCards, camera);
      } else renderer.render(this.group, camera);
    } finally {
      cards.material.depthWrite = true;
      cards.geometry = original;
      if (farCards && farOriginal) farCards.geometry = farOriginal;
      renderer.autoClear = autoClear;
    }
  }

  dispose(): void {
    this.depthBase.dispose();
    this.depthCard.material.dispose();
    this.cardView?.dispose();
    this.farView?.dispose();
    if (this.batches) [...this.nearBatches, this.batches[1], ...(this.farCards ? [this.farCards] : [])].forEach((batch) => this.disposeBatch(batch));
    for (const asset of this.treeAssets.values()) this.disposeAsset(asset);
    this.atlas?.dispose();
    this.extraAtlases.forEach((atlas) => atlas.dispose());
    this.groveAtlases.forEach(atlas => atlas.dispose());
    for (const { patches } of this.groveBakes.values()) this.disposeGroves(patches);
    this.groveBakes.clear();
    this.cache?.dispose();
  }
}
