import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Settings } from '../settings/Settings';

/**
 * Procedural terrain as a WORLD-ANCHORED LOD chunk grid (D1 + D2).
 *
 * The world is divided into square chunks locked to a fixed world grid. Each
 * chunk's LOD (vertex density) is chosen by its distance from the camera.
 * Because chunks are world-anchored, a given world point ALWAYS renders at the
 * same resolution and height regardless of camera position — no camera-centered
 * sliding, no "pull up/down" as you move (unlike a naive moving clipmap).
 *
 * All chunks of a LOD band are merged into ONE BufferGeometry (one draw call per
 * band), keeping draw-call count tiny despite thousands of chunks. Chunk world
 * xz is baked into vertex positions at merge time; heights are computed per-
 * vertex in the shader so settings changes apply live. Nothing is culled —
 * bands extend to the horizon (~8 km) and get coarser with range.
 *
 * Texturing is fully procedural (D2). Milestone 2 adds SSDM-style foliage.
 */

// LOD bands. radius = outer edge of band (metres); band i covers
// [radius of band i-1, radius of band i]. spacing * cells = edge, all powers of
// two so vertices align across the whole world grid (no cracks between chunks).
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
  uniform float uSkirt;
  attribute float aSkirt;
  varying vec3 vWorld;

  ${NOISE_GLSL}

  void main(){
    // position.xz are world-space coords (baked at merge time, y=0). Boundary
    // rows are snapped onto the coarser neighbor's grid at build time (no
    // T-junctions), and coarse edges facing a finer band are skirted DOWN so they
    // can't poke up through the fine surface at the band overlap (D1 seam fix).
    vec3 wpos = vec3(position.x, height(position.xz) * uAmplitude - aSkirt * uSkirt, position.z);
    vWorld = wpos;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(wpos, 1.0);
  }
`;

const FRAGMENT_GLSL = /* glsl */ `
  uniform float uAmplitude;
  uniform float uFeatureScale;
  uniform float uDetailAmount;
  uniform float uGrassAmount;
  uniform float uGrassDensity;
  uniform float uBump;
  uniform float uFogDensity;
  uniform vec3 uCam;
  uniform vec3 uGrassColor;
  uniform vec3 uGrassColor2;
  uniform vec3 uDirtColor;
  uniform vec3 uRockColor;
  uniform vec3 uFogColor;
  uniform vec3 uLightDir;
  varying vec3 vWorld;

  ${NOISE_GLSL}

  // Foliage micro-bump field (world-space anchored, D3 principle).
  float micro(vec2 xz){ return fbm(xz * uGrassDensity) * 2.0; }

  float macroH(vec2 xz){ return height(xz) * uAmplitude; }

  vec3 analyticNormal(vec2 xz){
    float e = 0.12;
    vec3 n = normalize(vec3(
      (macroH(xz - vec2(e,0.0)) - macroH(xz + vec2(e,0.0))),
      2.0*e,
      (macroH(xz - vec2(0.0,e)) - macroH(xz + vec2(0.0,e)))));
    if (n.y < 0.0) n = -n;
    return n;
  }

  void main(){
    vec2 xz = vWorld.xz;
    vec3 macroN = analyticNormal(xz);

    // Slope drives biome: grass on gentle slopes, rock/dirt on steep ones.
    float slope = 1.0 - macroN.y;
    float steep = smoothstep(0.42, 0.8, slope);
    vec3 base = mix(uDirtColor, uRockColor, steep);

    // Foliage coverage on gentle terrain, modulated by foliage density noise.
    float gentle = 1.0 - steep;
    float blades = fbm(xz * uGrassDensity);
    float grassMask = gentle * smoothstep(0.1, 0.85, blades) * uGrassAmount;
    vec3 grass = mix(uGrassColor, uGrassColor2, fract(blades * 3.0 + noise(xz*5.0)));
    base = mix(base, grass, grassMask);

    // Bumpy foliage normal: blend macro normal toward micro-displaced one.
    float e = 0.02;
    float mb = micro(xz);
    float mbl = micro(xz - vec2(e,0.0));
    float mbr = micro(xz + vec2(e,0.0));
    float mbd = micro(xz - vec2(0.0,e));
    float mbu = micro(xz + vec2(0.0,e));
    vec3 microN = normalize(vec3((mbl - mbr), 2.0*e, (mbd - mbu)));
    vec3 n = normalize(macroN + microN * uBump * 0.35);

    // Simple directional + hemisphere lighting.
    float diff = max(dot(n, normalize(uLightDir)), 0.0);
    float amb = 0.55 + 0.25 * (0.5 + 0.5*n.y);
    vec3 color = base * (amb + 0.9 * diff);

    // Fog = render distance fog (nothing is culled; horizon fades out).
    float dist = length(xz - uCam.xz);
    float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    color = mix(color, uFogColor, clamp(fog, 0.0, 1.0));

    gl_FragColor = vec4(color, 1.0);
  }
`;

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
  private range = 1;
  private snapX = 0;
  private snapZ = 0;
  private readonly sigs: (string | null)[] = LODS.map(() => null);
  private readonly queuedBands = new Set<number>();
  private static readonly frameBudget = 1; // LOD merges per frame (spread the cost)

  constructor(private readonly settings: Settings) {
    this.material = this.buildMaterial();
    LODS.forEach((lod) => {
      const template = new THREE.PlaneGeometry(lod.edge, lod.edge, lod.cells, lod.cells);
      template.rotateX(-Math.PI / 2);
      template.translate(lod.edge / 2, 0, lod.edge / 2);
      template.setAttribute(
        'aSkirt',
        new THREE.BufferAttribute(new Float32Array(template.attributes.position.count), 1),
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
    if (sx !== this.snapX || sz !== this.snapZ || range !== this.range) {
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
    u.uFeatureScale.value = s.get('featureScale', 1.6);
    u.uDetailAmount.value = s.get('detailAmount', 0.9);
    u.uGrassAmount.value = s.get('grassAmount', 0.85);
    u.uGrassDensity.value = s.get('grassDensity', 24);
    u.uBump.value = s.get('bumpStrength', 1.1);
    u.uSkirt.value = s.get('seamSkirt', 2);
    u.uFogDensity.value = s.get('fogDensity', 0.0025);
  }

  private buildMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL,
      fragmentShader: FRAGMENT_GLSL,
      side: THREE.DoubleSide,
      uniforms: {
        uAmplitude: { value: 7 },
        uFeatureScale: { value: 1.6 },
        uDetailAmount: { value: 0.9 },
        uCam: { value: new THREE.Vector3() },
        uGrassAmount: { value: 0.85 },
        uGrassDensity: { value: 24 },
        uBump: { value: 1.1 },
        uFogDensity: { value: 0.0025 },
        uSkirt: { value: 2 },
        uGrassColor: { value: new THREE.Color(0x6fae4a) },
        uGrassColor2: { value: new THREE.Color(0x3d7a34) },
        uDirtColor: { value: new THREE.Color(0x6b5638) },
        uRockColor: { value: new THREE.Color(0x7d8088) },
        uFogColor: { value: this.fogColor },
        uLightDir: { value: this.lightDir },
      },
    });
  }

  private bandRange(li: number, range: number) {
    const lod = LODS[li];
    const r1 = lod.radius * range;
    const r0 = li === 0 ? 0 : LODS[li - 1].radius * range;
    return { lod, r1, r0 };
  }

  /** Compute which LOD bands need rebuilding (chunk-coverage changed). */
  private scheduleRebuild(camX: number, camZ: number, range: number): void {
    LODS.forEach((_lod, li) => {
      const { lod, r1 } = this.bandRange(li, range);
      const e = lod.edge;
      const iMin = Math.floor((camX - r1) / e);
      const iMax = Math.floor((camX + r1) / e);
      const jMin = Math.floor((camZ - r1) / e);
      const jMax = Math.floor((camZ + r1) / e);
      const sig = `${r1}|${iMin}|${iMax}|${jMin}|${jMax}`;
      if (this.sigs[li] !== sig) this.queuedBands.add(li);
    });
  }

  /** Rebuild up to frameBudget LOD band meshes per call (avoids a frame hitch). */
  private processQueue(): void {
    let built = 0;
    for (const li of this.queuedBands) {
      if (built >= Terrain.frameBudget) break;
      this.queuedBands.delete(li);
      this.rebuildBand(li, this.snapX, this.snapZ);
      built++;
    }
  }

  private rebuildBand(li: number, camX: number, camZ: number): void {
    const range = this.range;
    const { lod, r1, r0 } = this.bandRange(li, range);
    const lm = this.lodMeshes[li];
    const e = lod.edge;

    const iMin = Math.floor((camX - r1) / e);
    const iMax = Math.floor((camX + r1) / e);
    const jMin = Math.floor((camZ - r1) / e);
    const jMax = Math.floor((camZ + r1) / e);

    const pieces: THREE.BufferGeometry[] = [];
    for (let i = iMin; i <= iMax; i++) {
      for (let j = jMin; j <= jMax; j++) {
        const cx = (i + 0.5) * e;
        const cz = (j + 0.5) * e;
        const d = Math.max(Math.abs(cx - camX), Math.abs(cz - camZ));
        if (d >= r0 && d < r1) {
          const g = lm.template.clone();
          this.adaptBoundary(g, lod.spacing, lod.edge, i, j, camX, camZ, r1);
          this.markFinerSkirt(g, lod.edge, i, j, camX, camZ, r0);
          g.translate(i * lod.edge, 0, j * lod.edge);
          pieces.push(g);
        }
      }
    }
    this.sigs[li] = `${r1}|${iMin}|${iMax}|${jMin}|${jMax}`;

    const merged = pieces.length ? mergeGeometries(pieces, false) : null;
    lm.mesh.geometry.dispose();
    lm.mesh.geometry = merged ?? new THREE.BufferGeometry();

    // Debug: expose vertex counts for the playtest harness.
    const ud = (this.group as unknown as { userData: Record<string, number> }).userData;
    ud[String(li)] = lm.mesh.geometry.attributes.position?.count ?? 0;
  }

  /**
   * Boundary snapping (D1 seam fix). `geo` is a chunk at cell (i,j) with spacing
   * `s` and local xz in [0, edge]. For each edge whose neighbor lives in a COARSER
   * band (spacing 2*s), snap this chunk's boundary-row vertices onto that neighbor's
   * grid. Both sides then share coincident vertices along the whole seam -> no
   * T-junctions, no cracks. (The finer side does the adapting. Edges facing a
   * finer/same band are left untouched — the finer chunk adapts to us instead.)
   */
  private adaptBoundary(
    geo: THREE.BufferGeometry,
    s: number,
    edge: number,
    i: number,
    j: number,
    camX: number,
    camZ: number,
    r1: number,
  ): void {
    // Neighbor is coarser iff its center lies beyond this band's outer radius.
    const coarser = (ni: number, nj: number) => {
      const cx = (ni + 0.5) * edge;
      const cz = (nj + 0.5) * edge;
      const d = Math.max(Math.abs(cx - camX), Math.abs(cz - camZ));
      return d >= r1;
    };
    const snapW = coarser(i - 1, j);
    const snapE = coarser(i + 1, j);
    const snapS = coarser(i, j - 1);
    const snapN = coarser(i, j + 1);
    if (!snapW && !snapE && !snapS && !snapN) return;

    const pos = geo.attributes.position as THREE.BufferAttribute;
    const step = 2 * s;
    const eps = 1e-3;
    for (let k = 0; k < pos.count; k++) {
      const x = pos.getX(k);
      const z = pos.getZ(k);
      const onW = x < eps;
      const onE = x > edge - eps;
      const onS = z < eps;
      const onN = z > edge - eps;
      if ((onW && snapW) || (onE && snapE)) pos.setZ(k, Math.round(z / step) * step);
      if ((onS && snapS) || (onN && snapN)) pos.setX(k, Math.round(x / step) * step);
    }
    pos.needsUpdate = true;
  }

  /**
   * Coarse-band seam skirt: mark the perimeter edges that face a FINER band with
   * aSkirt so those edges dip below the fine surface in the shader. Prevents the
   * coarse chunk from poking up through the fine surface at the band overlap
   * (the visible "ring"). Complements boundary snapping.
   */
  private markFinerSkirt(
    geo: THREE.BufferGeometry,
    edge: number,
    i: number,
    j: number,
    camX: number,
    camZ: number,
    r0: number,
  ): void {
    const finer = (ni: number, nj: number) => {
      const cx = (ni + 0.5) * edge;
      const cz = (nj + 0.5) * edge;
      const d = Math.max(Math.abs(cx - camX), Math.abs(cz - camZ));
      return d < r0;
    };
    const sk = {
      w: finer(i - 1, j),
      e: finer(i + 1, j),
      s: finer(i, j - 1),
      n: finer(i, j + 1),
    };
    if (!sk.w && !sk.e && !sk.s && !sk.n) return;

    const pos = geo.attributes.position as THREE.BufferAttribute;
    const a = geo.attributes.aSkirt as THREE.BufferAttribute;
    const eps = 1e-3;
    for (let k = 0; k < pos.count; k++) {
      const x = pos.getX(k);
      const z = pos.getZ(k);
      const onW = x < eps;
      const onE = x > edge - eps;
      const onS = z < eps;
      const onN = z > edge - eps;
      if ((onW && sk.w) || (onE && sk.e) || (onS && sk.s) || (onN && sk.n)) a.setX(k, 1);
    }
    a.needsUpdate = true;
  }

  dispose(): void {
    for (const lm of this.lodMeshes) {
      this.group.remove(lm.mesh);
      lm.mesh.geometry.dispose();
      lm.template.dispose();
    }
    this.material.dispose();
  }
}