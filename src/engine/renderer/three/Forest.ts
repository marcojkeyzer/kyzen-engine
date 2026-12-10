import * as THREE from 'three';
import type { Settings } from '../../settings/Settings';
import { TERRAIN_RADIUS, type Terrain } from '../../world/Terrain';
import { FOREST_FIELD_GLSL, groveNoise as groves, TREE_SITE_SPACING, treeRandom as random, treeSiteProbability } from '../../world/ForestField';
import { HAZE_GLSL, SKY_GLSL } from '../AtmosphereGLSL';
import { FOLIAGE_ALPHA_CUTOFF } from './CutoutTexture';
import { SURFACE_GRAIN_GLSL } from './SurfaceGrainTexture';
import { bakeTreeCard, buildTreeCard, buildTreeMesh, TREE_CARD_VIEWS } from './TreeAssets';
import { FOREST_GROUND_LOOKUP, ForestGroundCache } from './ForestGroundCache';

// Near and middle representations reuse individual trees. Far bands keep
// sparsely sampled trees at normal size; terrain shading fills in coverage.
const BANDS = [
  { step: TREE_SITE_SPACING, radius: 384 }, { step: 16, radius: 1152 }, { step: 64, radius: 2560 },
  { step: 128, radius: 5120 }, { step: 256, radius: 10240 }, { step: 512, radius: 20480 },
  { step: 1024, radius: Infinity },
];
const ORIGIN_STEP = 32;
const TREE_HEIGHT_LIMIT = 32;
const SCALE_MAX = 1.4;
const GROVE_BLEND = 52;
const CANOPY_BLEND = 110;
const capacity = (radius: number, step: number) => (2 * Math.ceil(radius * SCALE_MAX / step) + 2) ** 2;
const TREE_CAPACITY = capacity(BANDS[0].radius + GROVE_BLEND, BANDS[0].step) +
  capacity(BANDS[1].radius + CANOPY_BLEND, BANDS[1].step);
const HORIZON_SLOTS = 2; // View density tops out at 200% of the default sampling rate.
const HORIZON_CAPACITY = HORIZON_SLOTS * 6 * (2 * Math.ceil(40 * SCALE_MAX) + 2) ** 2;

const VERTEX = /* glsl */ `
  attribute vec4 aTree; // local XZ, height, crown width
  attribute vec3 aFade; // retained dither interval; cache texel index
  uniform vec2 uForestEye;
  uniform vec3 uLightDir;
  varying vec3 vRay;
  varying vec3 vTint;
  varying vec2 vCardUv;
  varying vec2 vFade;
  #ifdef FOREST_CARD
    varying float vCardAngle;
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
    vFade = aFade.xy;
    float angle = 38.0 * aTree.z;
    mat2 turn = mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
    // Vary crown spread and lean by height, without changing the root.
    float tier = clamp(position.y, 0.0, 1.0);
    vec2 lean = vec2(sin(angle + 2.0), cos(angle + 1.0)) * (0.14 * tier * tier);
    vec2 offset = (turn * position.xz + lean) * aTree.w;
    #ifdef FOREST_CARD
      vec2 toEye = uForestEye - aTree.xy;
      vec2 side = dot(toEye, toEye) > 0.001 ? normalize(vec2(toEye.y, -toEye.x)) : vec2(1.0, 0.0);
      vec2 localEye = transpose(turn) * toEye;
      vCardAngle = atan(localEye.x, localEye.y) * (2.0 / PI);
      offset = (side * position.x + lean) * aTree.w;
    #endif
    float climate = 1.0 - smoothstep(treeline - 120.0, treeline, floorY);
    float height = position.y * aTree.z * mix(0.55, 1.0, climate);
    vec3 local = vec3(aTree.x + offset.x, floorY + height, aTree.y + offset.y);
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
  varying vec2 vFade;
  #ifdef FOREST_CARD
    uniform sampler2D uTreeCard0, uTreeCard1, uTreeCard2, uTreeCard3;
    varying float vCardAngle;
    vec4 treeCard(int view, vec2 uv, vec2 dx, vec2 dy){
      if (view == 0) return textureGrad(uTreeCard0, uv, dx, dy);
      if (view == 1) return textureGrad(uTreeCard1, uv, dx, dy);
      if (view == 2) return textureGrad(uTreeCard2, uv, dx, dy);
      return textureGrad(uTreeCard3, uv, dx, dy);
    }
  #endif
  out vec4 outColor;
  #include <logdepthbuf_pars_fragment>
  ${SKY_GLSL}
  ${HAZE_GLSL}
  #ifdef FOREST_MESH
    ${SURFACE_GRAIN_GLSL}
    varying vec3 vLeafGrain;
    varying vec3 vLeafNormal;
  #endif
  float screenDither(){
    ivec2 p = ivec2(gl_FragCoord.xy) & 3;
    int a = (p.x ^ p.y) & 1, b = p.y & 1;
    return (float(8*a + 4*b + 2*((p.x ^ p.y) >> 1) + (p.y >> 1)) + 0.5) / 16.0;
  }
  void main(){
    vec3 rgb = vTint;
    #ifdef FOREST_MESH
      float footprint = max(length(dFdx(vLeafGrain.xy)), length(dFdy(vLeafGrain.xy)));
    #endif
    #ifdef FOREST_CARD
      vec2 dx = dFdx(vCardUv), dy = dFdy(vCardUv);
    #endif
    if (vFade.x > 0.0 || vFade.y < 1.0) {
      float dither = screenDither();
      if (dither < vFade.x || dither >= vFade.y) discard;
    }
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
      #ifdef FOREST_HORIZON
        bool tiny = true;
      #else
        bool tiny = max(length(dx), length(dy)) > 0.09;
      #endif
      if (tiny) {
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
    vec3 hazed = mix(skyRadiance(normalize(vRay), uLightDir), rgb, hazeVisibility(vRay, cameraPosition.y));
    outColor = linearToOutputTexel(vec4(hazed, 1.0));
  }
`;

interface Batch {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  trees: THREE.InstancedBufferAttribute;
  fade: THREE.InstancedBufferAttribute;
  count: number;
  dirty: boolean;
}

interface Tile {
  trees: number[];
  bounds: THREE.Box3;
  band: number;
  basin: number;
}

/** Sparse, view-culled forest. Never enters the terrain/relief capture. */
export class Forest {
  private readonly group = new THREE.Group();
  private readonly origin = new THREE.Vector2();
  private readonly view = new THREE.Matrix4();
  private readonly previousView = new THREE.Matrix4();
  private readonly frustum = new THREE.Frustum();
  private readonly eye = new THREE.Vector3();
  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly tiles: Tile[] = [];
  private batches?: [Batch, Batch, Batch];
  private readonly cards: THREE.DataTexture[] = [];
  private cache?: ForestGroundCache;
  private cacheRevision = -1;
  private scale = 1;
  private layoutKey = '';
  private boundsKey = '';
  private wasEnabled = false;

  constructor(private readonly settings: Settings, private readonly terrain: Terrain) {
    this.uniforms = { ...terrain.surfaceUniforms(), uForestOrigin: { value: this.origin },
      uElevationRings: { value: terrain.elevationRings }, uForestEye: { value: new THREE.Vector2() }, uForestGround: { value: null } };
  }

  get stats() {
    const [mesh, cards, horizon] = this.batches ?? [];
    return this.wasEnabled ? { mesh: mesh?.count ?? 0, cards: cards?.count ?? 0, horizon: horizon?.count ?? 0 }
      : { mesh: 0, cards: 0, horizon: 0 };
  }

  private init(): [Batch, Batch, Batch] {
    const tree = buildTreeMesh();
    for (let i = 0; i < TREE_CARD_VIEWS; i++) {
      const card = bakeTreeCard(tree, i * 2 * Math.PI / TREE_CARD_VIEWS);
      this.cards.push(card);
      this.uniforms[`uTreeCard${i}`] = { value: card };
    }
    this.cache = new ForestGroundCache(this.uniforms);
    this.uniforms.uForestGround.value = this.cache.target.texture;
    return [this.batch(tree, capacity(64, BANDS[0].step), 'FOREST_MESH'),
      this.batch(buildTreeCard(), TREE_CAPACITY, 'FOREST_CARD'),
      this.batch(buildTreeCard(), HORIZON_CAPACITY, 'FOREST_HORIZON')];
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
      defines: mode === 'FOREST_HORIZON' ? { FOREST_CARD: 1, FOREST_HORIZON: 1 } : { [mode]: 1 },
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false; // cull actual world-space instance tiles, not the source mesh
    this.group.add(mesh);
    return { mesh, trees, fade, count: 0, dirty: false };
  }

  private layout(x: number, z: number, scale: number, density: number, horizonDensity: number, range: number, seed: number): void {
    this.origin.set(x, z);
    this.group.position.set(x, 0, z);
    this.tiles.length = 0;
    const roots: number[] = [];
    let inner = 0;
    for (const [band, { step, radius }] of BANDS.entries()) {
      const outer = Math.min(range, radius * scale);
      if (outer <= inner) continue;
      if (band >= 2 && horizonDensity <= 0) break;
      const slots = band < 2 ? 1 : Math.ceil(horizonDensity);
      // Keep both tiers resident in the transition, with enough margin to
      // move within a snapped origin without exposing the packing boundary.
      const fadeIn = band === 1 ? GROVE_BLEND : band === 2 ? CANOPY_BLEND : 0;
      const fadeOut = band === 0 ? GROVE_BLEND : band === 1 ? CANOPY_BLEND : 0;
      const packInner = Math.max(0, inner - (fadeIn ? fadeIn * scale + ORIGIN_STEP : 0));
      const packOuter = Math.min(range, outer + (fadeOut ? fadeOut * scale + ORIGIN_STEP : 0));
      const edge = 4 * step;
      const minX = Math.floor((x - packOuter) / edge), maxX = Math.ceil((x + packOuter) / edge);
      const minZ = Math.floor((z - packOuter) / edge), maxZ = Math.ceil((z + packOuter) / edge);
      for (let j = minZ; j < maxZ; j++) {
        for (let i = minX; i < maxX; i++) {
          const tx = i * edge, tz = j * edge;
          if (band > 0 && Math.max(Math.abs(tx + edge * 0.5 - x), Math.abs(tz + edge * 0.5 - z)) + edge * 0.5 <= packInner) continue;
          const trees: number[] = [];
          for (let v = 0; v < 4; v++) {
            for (let u = 0; u < 4; u++) {
              let col = i * 4 + u, row = j * 4 + v;
              if (band === 1) {
                // Choose a real fine-grid tree as the representative of each
                // 2x2 cell; its heading and height survive the transition.
                const child = Math.floor(4 * random(col, row, seed + 723));
                col = 2 * col + (child & 1); row = 2 * row + (child >> 1);
              }
              for (let slot = 0; slot < slots; slot++) {
                let siteCol = col, siteRow = row;
                if (band >= 2) {
                  const salt = seed + slot * 7193;
                  if (horizonDensity - slot < 1 && random(col, row, salt + 4199) >= horizonDensity - slot) continue;
                  // Draw a sparse subset of the actual 8 m planting grid.
                  // A second representative comes from the opposite half
                  // of the coarse cell, without moving the first site.
                  const subdivisions = step / TREE_SITE_SPACING;
                  const across = (random(col, row, seed + 1559) + slot * 0.5) % 1;
                  siteCol = col * subdivisions + Math.floor(subdivisions * across);
                  siteRow = row * subdivisions + Math.floor(subdivisions * random(col, row, salt + 1571));
                }
                const rand = random(siteCol, siteRow, seed + 2701);
                const rx = siteCol * TREE_SITE_SPACING + Math.floor(TREE_SITE_SPACING * (0.05 + 0.90 * rand));
                const rz = siteRow * TREE_SITE_SPACING + Math.floor(TREE_SITE_SPACING * (0.05 + 0.90 * random(siteCol, siteRow, seed + 3115)));
                const d = Math.max(Math.abs(rx - x), Math.abs(rz - z));
                if ((band > 0 && d <= packInner) || d > packOuter) continue;
                const broad = groves(rx, rz, seed + 200, 510), local = groves(rx, rz, seed + 241, 97);
                const clump = 0.66 * broad + 0.34 * local;
                const chance = random(siteCol, siteRow, seed + 107);
                if (clump < 0.68 - 0.45 * density || chance > treeSiteProbability(density)) continue;
                const height = 12 + rand * 13 + broad * 4;
                // Horizon crowns never scale with the sampling tile size.
                const width = height * (0.65 + 0.24 * clump + 0.25 * random(siteCol, siteRow, seed + 889)) * (band === 1 ? 1.56 : 1);
                trees.push(rx - x, rz - z, height, width, roots.length / 4);
                roots.push(rx - x, rz - z, clump, chance);
              }
            }
          }
          if (trees.length) {
            // Expand by the furthest rotated crown tip, even if its root is
            // just outside the view. Vertical bounds are set when culling.
            const pad = 48;
            const min = new THREE.Vector3(tx - pad, 0, tz - pad), max = new THREE.Vector3(tx + edge + pad, 0, tz + edge + pad);
            const distance = Math.hypot(Math.max(Math.abs(min.x), Math.abs(max.x)), Math.max(Math.abs(min.z), Math.abs(max.z)));
            const basin = THREE.MathUtils.smoothstep(distance, 130, 370);
            this.tiles.push({ trees, band, basin, bounds: new THREE.Box3(min, max) });
          }
        }
      }
      inner = outer;
      if (inner === range) break;
    }
    this.cache!.setCandidates(roots);
    this.cacheRevision = -1;
  }

  private populate(batches: [Batch, Batch, Batch], scale: number, low: number, baseMax: number, mountainMax: number, treeline: number): void {
    for (const b of batches) { b.count = 0; b.dirty = false; }
    const eyeX = this.eye.x - this.origin.x, eyeZ = this.eye.z - this.origin.y;
    const groveMin = (BANDS[0].radius - GROVE_BLEND) * scale, groveMax = (BANDS[0].radius + GROVE_BLEND) * scale;
    const patchMin = (BANDS[1].radius - CANOPY_BLEND) * scale, patchMax = (BANDS[1].radius + CANOPY_BLEND) * scale;
    for (const { trees, bounds, band, basin } of this.tiles) {
      const floorMax = Math.min(treeline, baseMax + basin * mountainMax);
      bounds.min.y = low; bounds.max.y = floorMax + 36;
      if (!this.frustum.intersectsBox(bounds)) continue;
      // The maximum possible crown height is a conservative vertical LOD
      // bound. A camera far above the starter basin can skip 3D trunks there.
      const altitude = Math.max(0, this.eye.y - bounds.max.y);
      for (let i = 0; i < trees.length; i += 5) {
        const dx = trees[i] - eyeX, dz = trees[i + 1] - eyeZ;
        const d = Math.max(Math.abs(dx), Math.abs(dz));
        if (band === 0) {
          const fine = 1 - THREE.MathUtils.smoothstep(d, groveMin, groveMax);
          const d2 = dx * dx + dz * dz + altitude * altitude;
          const cardStart = (33 * scale) ** 2, cardEnd = (51 * scale) ** 2;
          const meshLimit = (1 - THREE.MathUtils.smoothstep(d2, cardStart, cardEnd)) * fine;
          this.push(batches[0], trees, i, 0, meshLimit);
          this.push(batches[1], trees, i, meshLimit, fine);
        } else if (band === 1) {
          const lo = 1 - THREE.MathUtils.smoothstep(d, groveMin, groveMax);
          const hi = 1 - THREE.MathUtils.smoothstep(d, patchMin, patchMax);
          this.push(batches[1], trees, i, lo, hi);
        } else {
          const lo = band === 2 ? 1 - THREE.MathUtils.smoothstep(d, patchMin, patchMax) : 0;
          this.push(batches[2], trees, i, lo, 1);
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

  private push(b: Batch, trees: number[], i: number, lo: number, hi: number): void {
    if (hi - lo < 0.03) return;
    const offset = 4 * b.count, fadeIndex = 3 * b.count++;
    const data = b.trees.array, fade = b.fade.array;
    for (let k = 0; k < 4; k++) {
      const v = Math.fround(trees[i + k]);
      if (data[offset + k] !== v) { data[offset + k] = v; b.dirty = true; }
    }
    const start = Math.fround(lo), end = Math.fround(hi);
    const id = trees[i + 4];
    if (fade[fadeIndex] !== start || fade[fadeIndex + 1] !== end || fade[fadeIndex + 2] !== id) {
      fade[fadeIndex] = start; fade[fadeIndex + 1] = end; fade[fadeIndex + 2] = id; b.dirty = true;
    }
  }

  prepare(camera: THREE.PerspectiveCamera, drawHeight: number): void {
    this.scale = THREE.MathUtils.clamp(Math.round(drawHeight * camera.projectionMatrix.elements[5] / (720 * Math.sqrt(3)) * 10) / 10, 0.7, SCALE_MAX);
    this.uniforms.uForestHorizon.value.set((BANDS[1].radius - CANOPY_BLEND) * this.scale, (BANDS[1].radius + CANOPY_BLEND) * this.scale);
  }

  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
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
    const horizonDensity = this.settings.get('forestHorizonDensity', 100) / 100;
    const key = `${x}:${z}:${scale}:${density}:${horizonDensity}:${range}:${seed}`;
    const moved = key !== this.layoutKey;
    if (moved) { this.layoutKey = key; this.layout(x, z, scale, density, horizonDensity, range, seed); }
    this.uniforms.uForestEye.value.set(this.eye.x - x, this.eye.z - z);
    const boundsKey = `${treeline}:${low}:${baseMax}:${mountainMax}`;
    const boundsChanged = this.boundsKey !== boundsKey;
    this.boundsKey = boundsKey;
    this.view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (moved || reenabled || boundsChanged || !this.previousView.equals(this.view)) {
      this.previousView.copy(this.view);
      this.frustum.setFromProjectionMatrix(this.view, camera.coordinateSystem);
      this.populate(batches, scale, low, baseMax, mountainMax, treeline);
    }
    if (!batches.some((b) => b.count > 0)) return;
    if (this.cacheRevision !== this.settings.revision) {
      this.cache!.refresh(renderer);
      this.cacheRevision = this.settings.revision;
    }
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { renderer.render(this.group, camera); }
    finally { renderer.autoClear = autoClear; }
  }

  dispose(): void {
    this.batches?.forEach(({ mesh }) => { mesh.geometry.dispose(); mesh.material.dispose(); });
    this.cards.forEach((card) => card.dispose());
    this.cache?.dispose();
  }
}
