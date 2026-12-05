import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Settings } from '../settings/Settings';
import { MOUNTAIN_FIELD_GLSL } from './MountainField';

/**
 * Procedural terrain as a WORLD-ANCHORED LOD chunk grid (D1 + D2).
 *
 * LOD bands are nested, world-aligned chunk rings. Nearby rings use finer
 * geometry; their outer edges align to the next coarser chunk grid. The
 * height field stays world-anchored when a region switches resolution.
 *
 * All chunks of a LOD band are merged into ONE BufferGeometry (one draw call per
 * band), keeping draw-call count tiny despite thousands of chunks. Chunk world
 * xz is baked into vertex positions at merge time; heights are computed per-
 * vertex in the shader so settings changes apply live. Nothing is culled —
 * bands extend to the horizon (~8 km) and get coarser with range.
 *
 * Texturing is fully procedural (D2). Milestone 2 adds SSDM-style foliage.
 */

// LOD bands. Radius is the target half-extent before outward grid alignment.
// spacing * cells = edge; power-of-two sizes nest across all bands.
const LODS = [
  { spacing: 1, edge: 16, cells: 16, radius: 96 },     // highest-poly near
  { spacing: 2, edge: 32, cells: 16, radius: 256 },
  { spacing: 4, edge: 64, cells: 16, radius: 512 },
  { spacing: 8, edge: 128, cells: 16, radius: 1024 },
  { spacing: 16, edge: 256, cells: 16, radius: 2048 },
  { spacing: 32, edge: 512, cells: 16, radius: 4096 },
  { spacing: 64, edge: 1024, cells: 16, radius: 8192 }, // coarse horizon
];

/** Shared GLSL: value noise + fBm + height field. Injected into both stages. */
const NOISE_GLSL = /* glsl */ `
  float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453123); }
  float noise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p);
    vec2 u = f*f*(3.0-2.0*f);
    return mix(
      mix(hash(i+vec2(0.0,0.0)), hash(i+vec2(1.0,0.0)), u.x),
      mix(hash(i+vec2(0.0,1.0)), hash(i+vec2(1.0,1.0)), u.x), u.y);
  }
  float fbm(vec2 p){
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 5; i++){ v += a*noise(p); p *= 2.0; a *= 0.5; }
    return v;
  }
  float height(vec2 xz){
    float f = uFeatureScale;
    float h = noise(xz*(0.02/f)) * 2.0 - 1.0; // broad hills
    h += fbm(xz*(0.08/f)) * 1.5;             // mid features
    h += fbm(xz*0.5) * (0.5*uDetailAmount);  // micro detail
    return h * 0.5;
  }
`;

const VERTEX_GLSL = /* glsl */ `
  uniform float uAmplitude;
  uniform float uFeatureScale;
  uniform float uDetailAmount;
  attribute vec2 aStitch;
  varying vec3 vWorld;
  #include <common>
  #include <logdepthbuf_pars_vertex>

  ${NOISE_GLSL}
  ${MOUNTAIN_FIELD_GLSL}

  float elevation(vec2 xz){
    float y = height(xz + uSeedOffset) * uAmplitude;
    if (uMountainHeight > 0.0) {
      vec3 mountain = mountainProfile(xz);
      if (mountain.x > 0.0) y += uMountainHeight * mountain.x * mountainCrags(xz).x;
    }
    return y;
  }

  void main(){
    vec2 xz = position.xz;
    // A fine boundary midpoint lies on the coarse edge segment in 3D.
    // Keep its XZ position rather than snapping two vertices to one point.
    float y = any(notEqual(aStitch, vec2(0.0)))
      ? 0.5 * (elevation(xz - aStitch) + elevation(xz + aStitch))
      : elevation(xz);
    vec3 wpos = vec3(xz.x, y, xz.y);
    vWorld = wpos;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(wpos, 1.0);
    #include <logdepthbuf_vertex>
  }
`;

const FRAGMENT_GLSL = /* glsl */ `
  uniform float uAmplitude;
  uniform vec4 uSnow; // snowline, variation, max-slope cosine, coverage
  uniform vec2 uStoneSlope;
  uniform float uDirtExposure;
  uniform float uFeatureScale;
  uniform float uDetailAmount;
  uniform float uGrassAmount;
  uniform float uGrassDensity;
  uniform float uBump;
  uniform float uFogDensity;
  uniform vec3 uCam;
  uniform vec3 uGrassColor;
  uniform vec3 uGrassColor2;
  uniform vec3 uDryGrassColor;
  uniform vec3 uDirtColor;
  uniform vec3 uRockColor;
  uniform vec3 uFogColor;
  uniform vec3 uLightDir;
  varying vec3 vWorld;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outMasks;
  #include <logdepthbuf_pars_fragment>

  ${NOISE_GLSL}
  ${MOUNTAIN_FIELD_GLSL}

  float resolved(float cells){ return 1.0 - smoothstep(0.2, 0.75, cells); }

  float textureBand(vec2 p, float frequency, float footprint){
    float w = resolved(frequency * footprint);
    return w > 0.0 ? mix(0.5, noise(p * frequency), w) : 0.5;
  }

  vec2 noiseGradient(vec2 p){ return noiseField(p).yz; }

  vec3 terrainNormal(vec2 gradient){ return normalize(vec3(-gradient.x, 1.0, -gradient.y)); }

  void main(){
    vec2 xz = vWorld.xz + uSeedOffset;
    vec2 sx = dFdx(xz), sy = dFdy(xz);
    float footprint = max(length(sx), length(sy));

    // Lighting samples the continuous height field, not the rasterized face.
    // Drop unresolved octaves from its normal, but keep biome slope based on
    // the same broad world features at every mesh LOD and camera distance.
    float broadFreq = 0.02 / uFeatureScale;
    vec3 hills = band(xz, broadFreq, vec2(0.0));
    vec2 biomeGradient = hills.yz;
    // Use the same broad height samples as the slope and the mean of the
    // remaining octaves. No second full height-field evaluation per pixel.
    float biomeHeight = hills.x - 0.5 + 0.082 + 0.121*uDetailAmount;
    vec2 gradient = biomeGradient;
    float frequency = 0.08 / uFeatureScale, gain = 0.375;
    for (int i = 0; i < 5; i++) {
      float w = resolved(frequency * footprint);
      if (i < 2 || w > 0.0) {
        vec3 foothill = gain * band(xz, frequency, vec2(0.0));
        if (i < 2) {
          biomeGradient += foothill.yz;
          biomeHeight += foothill.x;
        }
        gradient += foothill.yz * w;
      }
      frequency *= 2.0;
      gain *= 0.5;
    }
    frequency = 0.5;
    gain = 0.125 * uDetailAmount;
    for (int i = 0; i < 5; i++) {
      float w = resolved(frequency * footprint);
      if (w <= 0.0) break;
      gradient += noiseGradient(xz * frequency) * (frequency * gain * w);
      frequency *= 2.0;
      gain *= 0.5;
    }
    biomeGradient *= uAmplitude;
    gradient *= uAmplitude;
    float alpine = 0.0;
    float elevationForBiome = biomeHeight * uAmplitude;
    if (uMountainHeight > 0.0) {
      vec3 mountain = uMountainHeight * mountainProfile(vWorld.xz);
      if (mountain.x > 0.0) {
        vec3 crag = mountainCrags(vWorld.xz);
        biomeGradient += mountain.yz;
        gradient += mountain.yz * crag.x + mountain.x * crag.yz * resolved(0.033 * footprint);
        // The biome follows the continuous landform, not a coarse triangle's
        // interpolated height. Use the same underlying field at every LOD.
        elevationForBiome += mountain.x * crag.x;
        alpine = smoothstep(175.0, 350.0, mountain.x);
      }
    }
    float slope = terrainNormal(biomeGradient).y;
    float steep = max(alpine, 1.0 - smoothstep(uStoneSlope.x, uStoneSlope.y, slope));
    float snowline = uSnow.x + uSnow.y * (2.0 * noise(xz * 0.018) - 1.0);
    float snowSlope = smoothstep(uSnow.z - 0.08, uSnow.z + 0.10, slope);
    float snow = uSnow.w * smoothstep(snowline - 14.0, snowline + 20.0, elevationForBiome) * snowSlope;

    // World-space soil aggregate and weathered rock. Smaller texture bands
    // disappear by pixel footprint, not by distance or terrain triangle size.
    float earth = 0.65 * textureBand(xz, 0.27, footprint) + 0.35 * textureBand(xz, 3.8, footprint);
    vec3 soil = uDirtColor * mix(vec3(0.67, 0.70, 0.74), vec3(1.20, 1.15, 1.08), earth);
    float stone = 0.72 * textureBand(xz + vec2(63.0, 12.0), 0.19, footprint)
                + 0.28 * textureBand(xz, 1.9, footprint);
    vec3 rock = uRockColor * mix(0.69, 1.27, stone);
    vec3 snowColor = vec3(0.78, 0.82, 0.86) * mix(0.87, 1.03, textureBand(xz, 0.85, footprint));

    // The grass mask and grain keep the same world scale at all distances.
    vec2 p = xz + vec2(28.0, -37.0);
    float meadow = 0.65 * noise(p * 0.085) + 0.35 * noise(p * 0.33);
    float thatch = smoothstep(0.46, 0.79, meadow);
    vec3 grass = mix(uGrassColor2, uGrassColor, smoothstep(0.17, 0.74, meadow));
    grass = mix(grass, uDryGrassColor, 0.46 * thatch);
    mat2 leafGrain = mat2(0.87, -0.50, 0.50, 0.87);
    vec2 grainScale = vec2(1.0, 0.27) * uGrassDensity;
    vec2 grain = (leafGrain * xz) * grainScale;
    grass *= 1.0 + (noise(grain) - 0.5) * 0.46;

    float patchNoise = mix(noise(xz * 0.8), noise(xz * 2.1), 0.35);
    float threshold = mix(1.0, -0.12, uGrassAmount);
    float soilPatch = uDirtExposure * smoothstep(0.47, 0.78, noise(xz * 0.30 + vec2(42.0, 19.0)));
    float grassMask = (1.0 - snow) * (1.0 - steep) * (1.0 - soilPatch)
                    * smoothstep(threshold, threshold + 0.12, patchNoise);
    float stoneMask = (1.0 - snow) * steep;
    float dirtMask = max(0.0, 1.0 - grassMask - snow - stoneMask);
    vec3 base = grass * grassMask + snowColor * snow + rock * stoneMask + soil * dirtMask;
    vec3 n = terrainNormal(gradient);
    float bump = uBump * grassMask;
    if (bump > 0.0) {
      vec2 bladeGradient = transpose(leafGrain) * (noiseGradient(grain) * vec2(1.0, 0.27));
      n = normalize(n + vec3(-bladeGradient.x, 0.0, -bladeGradient.y) * (0.23 * bump));
    }

    // A cool open sky, softer earth bounce and warm direct sun. Keep the
    // grass in a restrained range before converting linear RGB for display.
    float diff = max(dot(n, uLightDir), 0.0);
    vec3 ambient = mix(vec3(0.36, 0.32, 0.27), vec3(0.62, 0.68, 0.74), 0.5 + 0.5*n.y);
    vec3 color = base * (ambient + vec3(0.67, 0.61, 0.51) * diff);

    // Fog = render distance fog (nothing is culled; horizon fades out).
    float dist = length(xz - uCam.xz);
    float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    color = mix(color, uFogColor, clamp(fog, 0.0, 1.0));

    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(color, 1.0));
    // Second capture attachment: linear grass/snow/stone/dirt weights.
    outMasks = vec4(grassMask, snow, stoneMask, dirtMask);
  }
`;

interface BandBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface BandLayout {
  outer: BandBounds;
  inner?: BandBounds;
  signature: string;
}

interface LodMesh {
  mesh: THREE.Mesh;
  template: THREE.BufferGeometry;
  lod: (typeof LODS)[number];
}

export class Terrain {
  readonly group = new THREE.Group();
  readonly fogColor = new THREE.Color(0xbcd2e6);

  private readonly lodMeshes: LodMesh[] = [];
  private readonly material: THREE.ShaderMaterial;
  private readonly cam = new THREE.Vector3();
  private readonly lightDir = new THREE.Vector3(0.6, 0.9, 0.35).normalize();
  private lastAz = -1;
  private lastEl = -1;
  private range = 1;
  private snapX = NaN;
  private snapZ = NaN;
  private readonly sigs: (string | null)[] = LODS.map(() => null);
  private readonly queuedBands = new Map<number, BandLayout>();
  private readonly stagedBands = new Map<number, { geometry: THREE.BufferGeometry; signature: string }>();
  private static readonly frameBudget = 1; // LOD merges per frame (spread the cost)

  constructor(private readonly settings: Settings) {
    this.material = this.buildMaterial();
    LODS.forEach((lod) => {
      const template = new THREE.PlaneGeometry(lod.edge, lod.edge, lod.cells, lod.cells);
      template.rotateX(-Math.PI / 2);
      template.translate(lod.edge / 2, 0, lod.edge / 2);
      template.deleteAttribute('normal');
      template.deleteAttribute('uv');
      template.setAttribute(
        'aStitch',
        new THREE.BufferAttribute(new Float32Array(template.attributes.position.count * 2), 2),
      );
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), this.material);
      mesh.frustumCulled = false;
      this.group.add(mesh);
      this.lodMeshes.push({ mesh, template, lod });
    });
  }

  /** Update chunk placement + live settings. Call every frame. */
  update(camera: THREE.Camera): void {
    this.cam.copy(camera.position);

    // Rebuild chunks only when the snapped camera crosses a 32m world step, so
    // the chunk grid is stable between steps (no per-frame churn / sliding).
    const snap = 32;
    const sx = Math.round(this.cam.x / snap) * snap;
    const sz = Math.round(this.cam.z / snap) * snap;
    const range = this.settings.get('terrainRange', 1);
    if (!this.queuedBands.size && (sx !== this.snapX || sz !== this.snapZ || range !== this.range)) {
      this.snapX = sx;
      this.snapZ = sz;
      this.range = range;
      this.scheduleRebuild(sx, sz, range);
    }
    // Spread LOD merges across frames so no single frame hitches.
    this.processQueue();

    const s = this.settings;
    const u = this.material.uniforms;
    u.uCam.value.copy(this.cam);
    u.uAmplitude.value = s.get('terrainAmplitude', 7);
    u.uMountainHeight.value = s.get('mountainHeight', 420);
    u.uMountainScale.value = s.get('mountainScale', 760);
    u.uMountainDensity.value = s.get('mountainDensity', 0.58);
    u.uRidgeSharpness.value = s.get('ridgeSharpness', 1.85);
    u.uTerrainWarp.value = s.get('terrainWarp', 0.70);
    u.uValleyDepth.value = s.get('valleyDepth', 0.45);
    u.uCragStrength.value = s.get('cragStrength', 0.18);
    const seed = s.get('terrainSeed');
    u.uSeedOffset.value.set(73.173 * seed, -37.819 * seed);
    u.uSnow.value.set(s.get('snowLine', 235), s.get('snowSpread', 45), Math.cos(THREE.MathUtils.degToRad(s.get('snowSlope', 58))), s.get('snowCoverage', 1));
    const stoneSlope = s.get('rockSlope', 33);
    u.uStoneSlope.value.set(Math.cos(THREE.MathUtils.degToRad(stoneSlope + 12)), Math.cos(THREE.MathUtils.degToRad(stoneSlope - 8)));
    u.uDirtExposure.value = s.get('dirtExposure', 0.07);
    u.uFeatureScale.value = s.get('featureScale', 1.6);
    u.uDetailAmount.value = s.get('detailAmount', 0.9);
    u.uGrassAmount.value = s.get('grassAmount', 0.85);
    u.uGrassDensity.value = s.get('grassDensity', 24);
    u.uBump.value = s.get('bumpStrength', 1.1);
    u.uFogDensity.value = s.get('fogDensity', 0.0012);

    // Sun direction is a live setting (azimuth/elevation in degrees).
    const az = s.get('sunAzimuth', 35);
    const el = s.get('sunElevation', 55);
    if (az !== this.lastAz || el !== this.lastEl) {
      this.lastAz = az;
      this.lastEl = el;
      const a = THREE.MathUtils.degToRad(az);
      const e = THREE.MathUtils.degToRad(el);
      const h = Math.cos(e);
      this.lightDir.set(h * Math.sin(a), Math.sin(e), h * Math.cos(a)).normalize();
    }
    u.uLightDir.value.copy(this.lightDir);
  }

  private buildMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL,
      fragmentShader: FRAGMENT_GLSL,
      glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide,
      uniforms: {
        uAmplitude: { value: 7 },
        uMountainHeight: { value: 420 },
        uMountainScale: { value: 760 },
        uMountainDensity: { value: 0.58 },
        uRidgeSharpness: { value: 1.85 },
        uTerrainWarp: { value: 0.70 },
        uValleyDepth: { value: 0.45 },
        uCragStrength: { value: 0.18 },
        uSeedOffset: { value: new THREE.Vector2() },
        uSnow: { value: new THREE.Vector4(235, 45, 0.53, 1) },
        uStoneSlope: { value: new THREE.Vector2(0.70, 0.90) },
        uDirtExposure: { value: 0.07 },
        uFeatureScale: { value: 1.6 },
        uDetailAmount: { value: 0.9 },
        uCam: { value: new THREE.Vector3() },
        uGrassAmount: { value: 0.85 },
        uGrassDensity: { value: 24 },
        uBump: { value: 1.1 },
        uFogDensity: { value: 0.0012 },
        uGrassColor: { value: new THREE.Color(0x758657) },
        uGrassColor2: { value: new THREE.Color(0x44583c) },
        uDryGrassColor: { value: new THREE.Color(0xad9a65) },
        uDirtColor: { value: new THREE.Color(0x75604c) },
        uRockColor: { value: new THREE.Color(0x828079) },
        uFogColor: { value: this.fogColor },
        uLightDir: { value: this.lightDir },
      },
    });
  }

  private scheduleRebuild(camX: number, camZ: number, range: number): void {
    let inner: BandBounds | undefined;
    LODS.forEach((lod, li) => {
      // The next band uses this exact rectangle as its hole. Align to its
      // chunk size so both bands tile the boundary without gaps or overlap.
      const align = LODS[li + 1]?.edge ?? lod.edge;
      const r = lod.radius * range;
      const outer = {
        minX: Math.floor((camX - r) / align) * align,
        maxX: Math.ceil((camX + r) / align) * align,
        minZ: Math.floor((camZ - r) / align) * align,
        maxZ: Math.ceil((camZ + r) / align) * align,
      };
      const signature = JSON.stringify([outer, inner]);
      if (signature !== this.sigs[li]) this.queuedBands.set(li, { outer, inner, signature });
      inner = outer;
    });
  }

  private processQueue(): void {
    let built = 0;
    for (const [li, layout] of this.queuedBands) {
      if (built >= Terrain.frameBudget) break;
      this.stagedBands.set(li, { geometry: this.buildBand(li, layout), signature: layout.signature });
      this.queuedBands.delete(li);
      built++;
    }
    // Stage one band per frame but publish the new layout together. Showing a
    // new inner boundary against the old outer band would open transient gaps.
    if (this.queuedBands.size) return;
    for (const [li, band] of this.stagedBands) {
      const mesh = this.lodMeshes[li].mesh;
      mesh.geometry.dispose();
      mesh.geometry = band.geometry;
      this.sigs[li] = band.signature;
      this.group.userData[String(li)] = band.geometry.attributes.position?.count ?? 0;
    }
    this.stagedBands.clear();
  }

  private buildBand(li: number, { outer, inner }: BandLayout): THREE.BufferGeometry {
    const { lod, template } = this.lodMeshes[li];
    const e = lod.edge;
    const pieces: THREE.BufferGeometry[] = [];
    for (let x = outer.minX; x < outer.maxX; x += e) {
      for (let z = outer.minZ; z < outer.maxZ; z += e) {
        if (inner && x >= inner.minX && x < inner.maxX && z >= inner.minZ && z < inner.maxZ) continue;
        const g = template.clone();
        if (li + 1 < LODS.length) this.stitchBoundary(g, lod, x, z, outer);
        g.translate(x, 0, z);
        pieces.push(g);
      }
    }
    return (pieces.length ? mergeGeometries(pieces, false) : null) ?? new THREE.BufferGeometry();
  }

  private stitchBoundary(geo: THREE.BufferGeometry, lod: (typeof LODS)[number], x: number, z: number, outer: BandBounds): void {
    const { edge, spacing, cells } = lod;
    const west = x === outer.minX, east = x + edge === outer.maxX;
    const south = z === outer.minZ, north = z + edge === outer.maxZ;
    if (!west && !east && !south && !north) return;

    // PlaneGeometry emits rows of (cells+1) vertices, going from z=0 to
    // z=edge after rotation. Only odd positions are coarse-edge midpoints.
    const stride = cells + 1;
    const stitch = geo.attributes.aStitch;
    for (let k = 1; k < cells; k += 2) {
      if (west) stitch.setY(k * stride, spacing);
      if (east) stitch.setY(k * stride + cells, spacing);
      if (south) stitch.setX(k, spacing);
      if (north) stitch.setX(cells * stride + k, spacing);
    }
  }

  dispose(): void {
    for (const lm of this.lodMeshes) {
      this.group.remove(lm.mesh);
      lm.mesh.geometry.dispose();
      lm.template.dispose();
    }
    for (const band of this.stagedBands.values()) band.geometry.dispose();
    this.material.dispose();
  }
}