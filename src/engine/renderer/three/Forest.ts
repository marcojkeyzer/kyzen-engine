import * as THREE from 'three';
import type { Settings } from '../../settings/Settings';
import { CANOPY_START_DISTANCE, elevationKey, TERRAIN_RADIUS, type Terrain } from '../../world/Terrain';
import { DISTANT_FOLIAGE_EXPOSURE, FOREST_FIELD_GLSL, GROVE_IMPOSTOR_FADE, GROVE_IMPOSTOR_FAR, groveNoise as groves, TREE_HEIGHT_GROVE, TREE_HEIGHT_RANDOM, TREE_MIN_HEIGHT, TREE_SITE_SPACING, TREE_WIDTH_BASE, TREE_WIDTH_GROVE, TREE_WIDTH_RANDOM, treeRandom as random, treeSiteProbability } from '../../world/ForestField';
import { HAZE_GLSL, SKY_GLSL } from '../AtmosphereGLSL';
import { SUN_SHADOW_GLSL } from '../SunlightGLSL';
import { FOLIAGE_ALPHA_CUTOFF } from './CutoutTexture';
import { SURFACE_GRAIN_GLSL } from './SurfaceGrainTexture';
import { bakeTreeCard, buildTreeCard, buildTreeMesh, TREE_CARD_VIEWS, TREE_CARD_WIDTH } from './TreeAssets';
import { FOREST_GROUND_LOOKUP, ForestGroundCache } from './ForestGroundCache';

// The elevated shell fills in the crown mass. Progressively sampled groups
// of actual tree sites supply side silhouettes, including along ridgelines.
const BANDS = [
  { step: TREE_SITE_SPACING, radius: 640, blend: 300 },
  { step: 16, radius: 1550, blend: 320 },
  { step: 32, radius: 3200, blend: 640 },
  { step: 64, radius: GROVE_IMPOSTOR_FAR - GROVE_IMPOSTOR_FADE, blend: GROVE_IMPOSTOR_FADE },
];
// Every cache tile owns a fixed run of candidate texels so moving the origin
// never renumbers roots that are still on screen.
const ROOT_BLOCK = 16;
const ORIGIN_STEP = 64;
const TREE_HEIGHT_LIMIT = 32;
const SCALE_MAX = 1.4;
// Mesh trees hand over to cards over a broad, per-tree stochastic band. A hard
// distance ring made a very visible arc of identical card trunks across dense
// forest; a stable per-tree hash mixes the two representations instead.
const MESH_FADE_START = 30;
const MESH_FADE_END = 96;
const capacity = (radius: number, step: number) => (2 * Math.ceil(radius / step) + 2) ** 2;
const TREE_CAPACITY = BANDS.reduce((total, { step, radius, blend }, band) =>
  total + capacity((radius + blend) * (band === 0 ? SCALE_MAX : 1), step), 0);

function bandEnd(band: number, scale: number): number {
  const { radius, blend } = BANDS[band];
  return band === 0 ? Math.max((radius + blend) * scale, CANOPY_START_DISTANCE + 120) : radius + blend;
}

function bandFade(d: number, band: number, end: number): number {
  const start = band === 0 ? Math.max(end - 380, CANOPY_START_DISTANCE + 80) : BANDS[band].radius;
  return THREE.MathUtils.smoothstep(d, start, end);
}

const VERTEX = /* glsl */ `
  attribute vec4 aTree; // local XZ, height, crown width
  attribute vec3 aFade; // retained dither interval; cache texel index
  uniform vec3 uLightDir;
  varying vec3 vRay;
  varying vec3 vTint;
  varying vec2 vCardUv;
  #ifdef FOREST_CARD
    varying float vCardAngle;
    flat varying float vOverhead;
  #endif
  #ifdef FOREST_MESH
    varying vec3 vLeafGrain;
    varying vec3 vLeafNormal;
  #endif
  #include <common>
  #include <logdepthbuf_pars_vertex>
  ${FOREST_FIELD_GLSL}
  ${FOREST_GROUND_LOOKUP}

  void main(){
    vec4 ground = round(texelFetch(uForestGround, forestTexel(int(aFade.z)), 0) * 255.0);
    if (ground.a < 1.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      #include <logdepthbuf_vertex>
      return;
    }
    float floorY = dot(ground.rgb, vec3(65536.0, 256.0, 1.0)) / 1024.0 - 8192.0;
    float treeline = uForestProfiles[int(ground.a) - 1].z;
    float angle = 38.0 * aTree.z;
    mat2 turn = mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
    // Vary crown spread and lean by height, without changing the root.
    float tier = clamp(position.y, 0.0, 1.0);
    vec2 lean = vec2(sin(angle + 2.0), cos(angle + 1.0)) * (0.14 * tier * tier);
    float climate = 1.0 - smoothstep(treeline - 120.0, treeline, floorY);
    float height = position.y * aTree.z * mix(0.55, 1.0, climate);
    vec3 local;
    #ifdef FOREST_CARD
      vec3 rootLocal = vec3(aTree.x, floorY, aTree.y);
      vec3 rootWorld = (modelMatrix * vec4(rootLocal, 1.0)).xyz;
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
      float crownY = 0.84 * aTree.z * mix(0.55, 1.0, climate);
      #ifdef FOREST_SHADOW
        float overhead = toEye.y;
      #else
        float crownRise = toEye.y - crownY;
        float overhead = crownRise / max(length(vec2(horizontal, crownRise)), 0.001);
      #endif
      float topChance = smoothstep(0.49, 0.83, overhead);
      vOverhead = float(topChance > fract(aTree.z * 333.913));
      vCardAngle = 0.0;
      if (vOverhead > 0.5) {
        vec2 crownXZ = turn * ((uv - 0.5) * vec2(${TREE_CARD_WIDTH}, -${TREE_CARD_WIDTH}) * aTree.w);
        local = rootLocal + vec3(crownXZ.x, crownY, crownXZ.y);
      } else {
        vec3 side = horizontal > 0.001 ? normalize(vec3(flatEye.y, 0.0, -flatEye.x))
          : normalize(vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]));
        vec3 up = normalize(cross(normalize(toEye), side));
        vec2 localEye = transpose(turn) * flatEye;
        vCardAngle = horizontal > 0.001 ? atan(localEye.x, localEye.y) * (2.0 / PI) : 0.0;
        local = rootLocal + (side * position.x + vec3(lean.x, 0.0, lean.y)) * aTree.w + up * height;
      }
    #else
      vec2 offset = (turn * position.xz + lean) * aTree.w;
      local = vec3(aTree.x + offset.x, floorY + height, aTree.y + offset.y);
    #endif
    vec4 view = modelViewMatrix * vec4(local, 1.0);
    vRay = transpose(mat3(viewMatrix)) * view.xyz;
    float shade = 0.83 + 0.28 * fract(12.17 * aTree.z);
    vec3 variation = mix(vec3(0.94, 1.02, 0.86), vec3(1.10, 0.98, 0.82), fract(3.14 * aTree.z));
    #ifdef FOREST_CARD
      vTint = variation * shade;
      vCardUv = uv;
    #else
      vec2 leafN = turn * normal.xz;
      vec3 N = normalize(vec3(leafN.x, normal.y * aTree.w / aTree.z, leafN.y));
      float ambient = mix(0.34, 0.69, 0.5 + 0.5 * N.y);
      float sun = max(0.0, dot(N, uLightDir));
      vTint = color * variation * shade * (ambient + sun * 0.48);
      vCardUv = vec2(0.0);
      #ifdef FOREST_MESH
        vLeafGrain = vec3((position.xz + vec2(0.73, 0.42) * position.y) * 118.0, step(color.r, color.g));
        vLeafNormal = N;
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
    uniform sampler2D uTreeCard0, uTreeCard1, uTreeCard2, uTreeCard3, uTreeCardTop;
    varying float vCardAngle;
    flat varying float vOverhead;
    vec4 treeCard(int view, vec2 uv, vec2 dx, vec2 dy){
      if (view == 0) return textureGrad(uTreeCard0, uv, dx, dy);
      if (view == 1) return textureGrad(uTreeCard1, uv, dx, dy);
      if (view == 2) return textureGrad(uTreeCard2, uv, dx, dy);
      return textureGrad(uTreeCard3, uv, dx, dy);
    }
  #endif
  out vec4 outColor;
  #include <logdepthbuf_pars_fragment>
  #ifndef FOREST_SHADOW
    ${SKY_GLSL}
    ${HAZE_GLSL}
    ${SUN_SHADOW_GLSL}
  #endif
  #ifdef FOREST_MESH
    ${SURFACE_GRAIN_GLSL}
    varying vec3 vLeafGrain;
    varying vec3 vLeafNormal;
  #endif
  void main(){
    vec3 rgb = vTint;
    #ifdef FOREST_MESH
      float footprint = max(length(dFdx(vLeafGrain.xy)), length(dFdy(vLeafGrain.xy)));
    #endif
    #ifdef FOREST_CARD
      vec2 dx = dFdx(vCardUv), dy = dFdy(vCardUv);
    #endif
    #include <logdepthbuf_fragment>
    #ifdef FOREST_MESH
      // Canopy-local parallax and depth relief. This shading does not warp
      // trunks or run another full-screen capture/grid pass.
      if (vLeafGrain.z > 0.5 && footprint < 1.4) {
        vec3 n = normalize(vLeafNormal);
        vec3 ray = normalize(vRay);
        float facing = clamp(-dot(n, ray), 0.0, 1.0);
        float lod = 1.0 - smoothstep(0.42, 1.4, footprint);
        float h = mipSurfaceGrain(vLeafGrain.xy, footprint).x - 0.5;
        vec2 viewShift = (ray + n * facing).xz + ray.y * vec2(0.73, 0.42);
        vec3 grain = mipSurfaceGrain(vLeafGrain.xy + viewShift * h * (0.85 * lod), footprint);
        rgb *= 1.0 + lod * (0.40 * (grain.x - 0.5) + 0.10 * dot(grain.yz, uLightDir.xz));
        #ifdef USE_LOGDEPTHBUF
          if (vIsPerspective > 0.0) {
            float inset = (1.0 - grain.x) * facing * lod * 0.08;
            gl_FragDepth = log2(vFragDepth + inset) * logDepthBufFC * 0.5;
          }
        #endif
      }
    #endif
    #ifdef FOREST_CARD
      float phase = mod(vCardAngle, 4.0);
      bool tiny = max(length(dx), length(dy)) > 0.09;
      if (vOverhead > 0.5) {
        vec4 card = textureGrad(uTreeCardTop, vCardUv, dx, dy);
        if (card.a < ${FOLIAGE_ALPHA_CUTOFF.toFixed(3)}) discard;
        rgb *= card.rgb;
      } else if (tiny) {
        // At a few pixels across, one mipmapped angle is enough.
        vec4 card = treeCard(int(floor(phase + 0.5)) % 4, vCardUv, dx, dy);
        if (card.a < ${FOLIAGE_ALPHA_CUTOFF.toFixed(3)}) discard;
        rgb *= card.rgb;
      } else {
        int frame = int(floor(phase));
        vec4 a = treeCard(frame, vCardUv, dx, dy);
        vec4 b = treeCard((frame + 1) % 4, vCardUv, dx, dy);
        float t = fract(phase), coverage = mix(a.a, b.a, t);
        if (coverage < ${FOLIAGE_ALPHA_CUTOFF.toFixed(3)}) discard;
        rgb *= mix(a.rgb * a.a, b.rgb * b.a, t) / coverage;
      }
    #endif
    #ifdef FOREST_SHADOW
      outColor = vec4(1.0);
    #else
      float shadow = sunVisibility(cameraPosition + vRay + uLightDir * 0.8);
      rgb *= mix(0.19, 0.62, sunDaylight(uLightDir)) + sunDirect(uLightDir) * (0.42 * shadow);
      #ifdef FOREST_CARD
        rgb *= mix(1.0, ${DISTANT_FOLIAGE_EXPOSURE}, smoothstep(${CANOPY_START_DISTANCE}.0, 1400.0, length(vRay.xz)));
      #endif
      vec3 hazed = mix(skyRadiance(normalize(vRay), uLightDir), rgb, hazeVisibility(vRay, cameraPosition.y));
      outColor = linearToOutputTexel(vec4(hazed, 1.0));
    #endif
  }
`;

interface Batch {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  caster: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  trees: THREE.InstancedBufferAttribute;
  fade: THREE.InstancedBufferAttribute;
  count: number;
  dirty: boolean;
}

interface Tile {
  trees: number[]; // world X, world Z, height, crown width (4 per tree)
  bounds: THREE.Box3;
  band: number;
  basin: number;
  rootBlock: number; // persistent texel block; -1 for an empty tile
}

/** World-anchored trees and grove impostors. Never enter the terrain/relief capture. */
export class Forest {
  private readonly group = new THREE.Group();
  private readonly casters = new THREE.Group();
  private readonly origin = new THREE.Vector2();
  private populated = false;
  private localCardCount = 0;
  private readonly eye = new THREE.Vector3();
  private readonly lodEye = new THREE.Vector3();
  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly tiles: Tile[] = [];
  private readonly tileCache = new Map<string, Tile>();
  private rootData = new Float32Array(0);
  private readonly freeRootBlocks: number[] = [];
  private nextRootBlock = 0;
  private layoutParams = '';
  private batches?: [Batch, Batch];
  private readonly cards: THREE.DataTexture[] = [];
  private cache?: ForestGroundCache;
  private cacheDirty = true;
  private plantingSettingsRevision = -1;
  private plantingKey = '';
  private cacheElevationRevision = -1;
  private scale = 1;
  private layoutKey = '';
  private boundsKey = '';
  private wasEnabled = false;

  constructor(private readonly settings: Settings, private readonly terrain: Terrain) {
    this.uniforms = { ...terrain.surfaceUniforms(),
      uElevationRings: { value: terrain.elevationRings }, uForestGround: { value: null } };
  }

  get stats() {
    const [mesh, cards] = this.batches ?? [];
    return this.wasEnabled ? { mesh: mesh?.count ?? 0, cards: cards?.count ?? 0 }
      : { mesh: 0, cards: 0 };
  }

  get shadowSceneKey(): string {
    return this.wasEnabled ? `${this.plantingKey}:${this.layoutParams}` : '';
  }

  private updatePlantingKey(): void {
    if (this.plantingSettingsRevision === this.settings.revision) return;
    this.plantingSettingsRevision = this.settings.revision;
    const u = this.uniforms;
    const profiles = ['uForestProfiles', 'uBiomeSnow', 'uBiomeSurface'].flatMap((key) =>
      u[key].value.flatMap((profile: THREE.Vector2 | THREE.Vector3 | THREE.Vector4) => profile.toArray()));
    const key = [elevationKey(u), u.uAlpineRock.value, u.uBiomeScale.value, u.uFallbackBiome.value,
      ...u.uBiomeClimateMasks.value, ...profiles].join(':');
    this.cacheDirty ||= key !== this.plantingKey;
    this.plantingKey = key;
  }

  private init(): [Batch, Batch] {
    const tree = buildTreeMesh();
    for (let i = 0; i < TREE_CARD_VIEWS; i++) {
      const card = bakeTreeCard(tree, i * 2 * Math.PI / TREE_CARD_VIEWS);
      this.cards.push(card);
      (this.uniforms[`uTreeCard${i}`] ??= { value: null }).value = card;
    }
    const top = bakeTreeCard(tree, 0, true);
    this.cards.push(top);
    this.uniforms.uTreeCardTop.value = top;
    this.cache = new ForestGroundCache(this.uniforms);
    this.uniforms.uForestGround.value = this.cache.target.texture;
    this.uniforms.uTreeCardsReady.value = 1;
    return [this.batch(tree, capacity(100 * SCALE_MAX, BANDS[0].step), 'FOREST_MESH'),
      this.batch(buildTreeCard(), TREE_CAPACITY, 'FOREST_CARD')];
  }

  private batch(base: THREE.BufferGeometry, capacity: number, mode: string): Batch {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = base.index;
    for (const [key, attrib] of Object.entries(base.attributes)) geometry.setAttribute(key, attrib);
    const trees = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
    const fade = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aTree', trees);
    geometry.setAttribute('aFade', fade);
    geometry.instanceCount = 0;
    const material = new THREE.ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms, glslVersion: THREE.GLSL3,
      vertexColors: mode === 'FOREST_MESH', side: THREE.FrontSide,
      defines: { [mode]: 1 },
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    this.group.add(mesh);
    const caster = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms, glslVersion: THREE.GLSL3,
      vertexColors: mode === 'FOREST_MESH', side: THREE.DoubleSide, colorWrite: false,
      defines: { [mode]: 1, FOREST_SHADOW: 1 },
    }));
    caster.frustumCulled = false;
    this.casters.add(caster);
    return { mesh, caster, trees, fade, count: 0, dirty: false };
  }

  private layout(x: number, z: number, scale: number, density: number, range: number, seed: number): void {
    this.origin.set(x, z);
    this.group.position.set(x, 0, z);
    this.casters.position.copy(this.group.position);
    const params = `${scale}:${density}:${range}:${seed}`;
    if (params !== this.layoutParams) {
      this.layoutParams = params;
      this.tileCache.clear();
      this.freeRootBlocks.length = 0;
      this.nextRootBlock = 0;
    }
    this.tiles.length = 0;
    const required = new Set<string>();
    for (const [band, { step }] of BANDS.entries()) {
      const previousEnd = band > 0 ? bandEnd(band - 1, scale) : 0;
      const inner = band === 0 ? 0 : (band === 1 ? Math.max(previousEnd - 380, CANOPY_START_DISTANCE + 80) : BANDS[band - 1].radius);
      if (range <= inner) break;
      const packOuter = Math.min(range, bandEnd(band, scale)) + ORIGIN_STEP;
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
            // Expand by the furthest rotated crown tip, even if its root is
            // just outside the view. Vertical bounds are set when culling.
            const pad = 48;
            const min = new THREE.Vector3(tx - pad, 0, tz - pad), max = new THREE.Vector3(tx + edge + pad, 0, tz + edge + pad);
            const distance = Math.hypot(Math.max(Math.abs(min.x), Math.abs(max.x)), Math.max(Math.abs(min.z), Math.abs(max.z)));
            const basin = THREE.MathUtils.smoothstep(distance, 130, 370);
            // A stable block keeps every surviving root's cache texel fixed;
            // regenerated edge tiles only overwrite their own block.
            const block = trees.length ? (this.freeRootBlocks.pop() ?? this.nextRootBlock++) : -1;
            if (block < 0) {
              this.tileCache.set(key, { trees, band, basin, rootBlock: -1, bounds: new THREE.Box3(min, max) });
              continue;
            }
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
            tile = { trees, band, basin, rootBlock: block, bounds: new THREE.Box3(min, max) };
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
    this.cache!.setRoots(this.rootData, this.nextRootBlock * ROOT_BLOCK);
    this.cacheDirty = true;
  }

  private populate(batches: [Batch, Batch], scale: number, low: number, baseMax: number, mountainMax: number, treeline: number, seed: number, range: number): void {
    for (const b of batches) { b.count = 0; b.dirty = false; }
    const eyeX = this.lodEye.x, eyeZ = this.lodEye.z;
    const ends = BANDS.map((_, band) => bandEnd(band, scale));
    this.localCardCount = 0;
    for (const tile of this.tiles) {
      const { trees, bounds, band, basin } = tile;
      const cardCut = Math.min(range, ends[band]);
      const floorMax = Math.min(treeline, baseMax + basin * mountainMax);
      bounds.min.y = low; bounds.max.y = floorMax + 36;
      // Pack every tile in the current cache rather than only the last view's
      // frustum. The cache already limits this to the visible range, and a
      // stale frustum otherwise leaves holes at the leading edge while the
      // camera translates without turning.
      // The maximum possible crown height is a conservative vertical LOD
      // bound. A camera far above the starter basin can skip 3D trunks there.
      const altitude = Math.max(0, this.lodEye.y - bounds.max.y);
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
        if (stable < bandFade(d, band, ends[band])) continue;
        if (band > 0 && stable >= bandFade(d, band - 1, ends[band - 1])) continue;
        if (band === 0) {
          // Stable per-tree handover. Trees close to the camera are all 3D;
          // farther out an increasing, tree-stable fraction switches to cards.
          // Since the card is baked from the mesh, the mixture reads as depth
          // of foliage instead of a hard ring or a stippled dither band.
          const distance3 = Math.sqrt(distanceSq + altitude * altitude);
          const fade = THREE.MathUtils.smoothstep(distance3, MESH_FADE_START * scale, MESH_FADE_END * scale);
          if (stable > fade) this.push(batches[0], lx, lz, trees[i + 2], trees[i + 3], id);
          else {
            this.push(batches[1], lx, lz, trees[i + 2], trees[i + 3], id);
            this.localCardCount = batches[1].count;
          }
        } else {
          this.push(batches[1], lx, lz, trees[i + 2], trees[i + 3], id);
        }
      }
    }
    for (const b of batches) {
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

  private push(b: Batch, x: number, z: number, height: number, width: number, id: number): void {
    if (b.count >= b.trees.count) return;
    const offset = 4 * b.count, fadeIndex = 3 * b.count++;
    const data = b.trees.array, fade = b.fade.array;
    const fx = Math.fround(x), fz = Math.fround(z);
    const fh = Math.fround(height), fw = Math.fround(width);
    if (data[offset] !== fx || data[offset + 1] !== fz || data[offset + 2] !== fh || data[offset + 3] !== fw) {
      data[offset] = fx; data[offset + 1] = fz; data[offset + 2] = fh; data[offset + 3] = fw;
      b.dirty = true;
    }
    if (fade[fadeIndex] !== 0 || fade[fadeIndex + 1] !== 1 || fade[fadeIndex + 2] !== id) {
      fade[fadeIndex] = 0; fade[fadeIndex + 1] = 1; fade[fadeIndex + 2] = id; b.dirty = true;
    }
  }

  prepare(camera: THREE.PerspectiveCamera, drawHeight: number): void {
    this.scale = THREE.MathUtils.clamp(Math.round(drawHeight * camera.projectionMatrix.elements[5] / (720 * Math.sqrt(3)) * 10) / 10, 0.7, SCALE_MAX);
    // Bake the cards before the terrain pass so the raised canopy can sample
    // the same tree textures on its very first frame.
    if (this.settings.get('forestEnabled') > 0) this.batches ??= this.init();
    // The shell starts at a fixed world distance, independent of render range;
    // fade it in away from that inner edge.
    this.uniforms.uForestHorizon.value.set(CANOPY_START_DISTANCE, CANOPY_START_DISTANCE + 80);
  }

  update(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
    let density = 0, treeline = 0;
    if (this.settings.get('forestEnabled') > 0) {
      const profiles: THREE.Vector3[] = this.uniforms.uForestProfiles.value;
      const biomeRegions = this.settings.get('biomesEnabled', 1) > 0;
      this.settings.biomes.forEach(({ active }, i) => {
        if (!active || (!biomeRegions && i !== this.settings.fallbackBiome) || profiles[i].x <= 0) return;
        density = Math.max(density, profiles[i].x);
        treeline = Math.max(treeline, profiles[i].z);
      });
    }
    const enabled = density > 0;
    const reenabled = enabled && !this.wasEnabled;
    this.wasEnabled = enabled;
    this.terrain.canopy.visible = enabled;
    if (!enabled || !this.terrain.ready) return;
    const batches = this.batches ??= this.init();
    camera.updateWorldMatrix(true, false);
    this.eye.setFromMatrixPosition(camera.matrixWorld);
    const x = Math.round(this.eye.x / ORIGIN_STEP) * ORIGIN_STEP;
    const z = Math.round(this.eye.z / ORIGIN_STEP) * ORIGIN_STEP;
    const range = TERRAIN_RADIUS * this.settings.get('terrainRange', 1);
    const seed = this.settings.get('terrainSeed');
    const amplitude = this.settings.get('terrainAmplitude', 7);
    const baseMax = 0.5 * amplitude * (2.5 + 0.5 * this.settings.get('detailAmount', 0.9));
    const mountainMax = this.settings.get('mountainHeight', 420) * (1 + 0.5 * this.settings.get('cragStrength', 0.18));
    const low = -0.5 * amplitude - TREE_HEIGHT_LIMIT;
    const scale = this.scale;
    const key = `${x}:${z}:${scale}:${density}:${range}:${seed}`;
    const moved = key !== this.layoutKey;
    if (moved) { this.layoutKey = key; this.layout(x, z, scale, density, range, seed); }
    const boundsKey = `${treeline}:${low}:${baseMax}:${mountainMax}`;
    const boundsChanged = this.boundsKey !== boundsKey;
    this.boundsKey = boundsKey;
    // Choose the same LODs every time the camera returns, even if the route
    // crossed the layout boundary at another point. Rotation is shader-only.
    const lx = Math.round(this.eye.x / 32) * 32, ly = Math.round(this.eye.y / 16) * 16;
    const lz = Math.round(this.eye.z / 32) * 32;
    if (moved || reenabled || boundsChanged || !this.populated || lx !== this.lodEye.x || ly !== this.lodEye.y || lz !== this.lodEye.z) {
      this.lodEye.set(lx, ly, lz);
      this.populated = true;
      this.populate(batches, scale, low, baseMax, mountainMax, treeline, seed, range);
    }
    if (!batches.some((b) => b.count > 0)) return;
    this.updatePlantingKey();
    if (this.cacheDirty || this.cacheElevationRevision !== this.terrain.elevationRevision) {
      this.cache!.refresh(renderer);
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

  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
    if (!this.wasEnabled || !this.terrain.ready) return;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      if (this.terrain.canopy.visible) renderer.render(this.terrain.canopy, camera);
      renderer.render(this.group, camera);
    } finally { renderer.autoClear = autoClear; }
  }

  dispose(): void {
    this.batches?.forEach(({ mesh, caster }) => { mesh.geometry.dispose(); mesh.material.dispose(); caster.material.dispose(); });
    this.cards.forEach((card) => card.dispose());
    this.cache?.dispose();
  }
}
