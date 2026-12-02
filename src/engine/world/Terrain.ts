import * as THREE from 'three';
import type { Settings } from '../settings/Settings';

/**
 * Procedural terrain via a camera-centered clipmap (D1 + D2).
 *
 * Concentric square rings around the camera. Each ring has a coarser vertex
 * spacing than the one inside it, and every ring extends to a far horizon with
 * NO distance culling. All heights are a function of world XZ, so adjacent rings
 * agree at coincident vertices (no cracks) and the terrain stays pinned in world
 * space while the "window" follows the camera.
 *
 * Texturing is fully procedural (D2): slope-based grass/rock + world-space noise
 * for foliage detail. This is Milestone 1; the SSDM-style screen-space foliage
 * geometry is Milestone 2.
 */

// Ring definitions: { inner, outer, spacing, cellsAcross }.
// cellsAcross covers the FULL square (2*outer/spacing); the inner square is
// collapsed to the inner boundary in the vertex shader, forming an annulus.
const BASE_RINGS = [
  { outer: 32,  spacing: 2,  inner: 0 },     // 0 .. 32 m       (tight/dense)
  { outer: 128,  spacing: 4,  inner: 32 },   // 32 .. 128 m
  { outer: 512,  spacing: 8,  inner: 128 },  // 128 .. 512 m
  { outer: 2048, spacing: 16, inner: 512 },  // 512 .. 2048 m
  { outer: 8192, spacing: 32, inner: 2048 }, // 2048 .. 8192 m (far/coarse)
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
  uniform vec3 uCam;
  uniform float uInner;
  uniform float uOuter;
  uniform float uSkirt;
  varying vec3 vWorld;

  ${NOISE_GLSL}

  void main(){
    vec2 gp = position.xy * 2.0;          // cell coord in [-1,1]
    vec2 p = gp * uOuter;                 // world-space offset
    float m = max(abs(p.x), abs(p.y));
    float y = height(vec2(uCam.x + p.x, uCam.z + p.y)) * uAmplitude;
    if (m < uInner){
      // Collapse inner square -> annulus, and tuck under the inner ring so the
      // overlapping seam doesn't z-fight (D1 cleanup).
      p *= uInner / max(m, 1e-5);
      y -= uSkirt;
    }
    vec3 wpos = vec3(uCam.x + p.x, y, uCam.z + p.y);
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

export class Terrain {
  readonly group = new THREE.Group();
  readonly fogColor = new THREE.Color(0xbcd2e6);

  private rings: { mesh: THREE.Mesh; outer: number; inner: number }[] = [];
  private readonly cam = new THREE.Vector3();
  private readonly lightDir = new THREE.Vector3(0.6, 0.9, 0.35).normalize();
  private range = 1;
  private s0 = BASE_RINGS[0].spacing; // finest grid step (snap unit)

  constructor(private readonly settings: Settings) {
    this.build();
  }

  /** Update the clipmap window + live settings. Call every frame. */
  update(camera: THREE.Camera): void {
    this.maybeRebuild();
    // Snap the ring window to the finest grid step so the piecewise-linear
    // approximation stays locked to a world grid (no "slosh" while panning).
    const s0 = this.s0;
    this.cam.set(
      Math.round(camera.position.x / s0) * s0,
      0,
      Math.round(camera.position.z / s0) * s0,
    );
    const s = this.settings;
    for (const ring of this.rings) {
      const u = (ring.mesh.material as THREE.ShaderMaterial).uniforms;
      u.uCam.value.set(this.cam.x, 0, this.cam.z);
      u.uAmplitude.value = s.get('terrainAmplitude', 7);
      u.uFeatureScale.value = s.get('featureScale', 1.6);
      u.uDetailAmount.value = s.get('detailAmount', 0.9);
      u.uGrassAmount.value = s.get('grassAmount', 0.85);
      u.uGrassDensity.value = s.get('grassDensity', 24);
      u.uBump.value = s.get('bumpStrength', 1.1);
      u.uFogDensity.value = s.get('fogDensity', 0.0025);
    }
  }

  /** Rebuild ring geometry if the "terrain range" setting changed. */
  private maybeRebuild(): void {
    const next = this.settings.get('terrainRange', 1);
    if (next !== this.range) {
      this.range = next;
      this.clear();
      this.build();
    }
  }

  private build(): void {
    for (const def of BASE_RINGS) {
      const outer = def.outer * this.range;
      const inner = def.inner * this.range;
      const spacing = def.spacing * this.range;
      const cells = Math.round((2 * outer) / spacing);

      const geometry = new THREE.PlaneGeometry(1, 1, cells, cells);
      const material = new THREE.ShaderMaterial({
        vertexShader: VERTEX_GLSL,
        fragmentShader: FRAGMENT_GLSL,
        side: THREE.DoubleSide,
        uniforms: {
          uAmplitude: { value: this.settings.get('terrainAmplitude', 7) },
          uFeatureScale: { value: this.settings.get('featureScale', 1.6) },
          uDetailAmount: { value: this.settings.get('detailAmount', 0.9) },
          uCam: { value: new THREE.Vector3() },
          uInner: { value: inner },
          uOuter: { value: outer },
          uSkirt: { value: Math.max(def.spacing, 0.25) * this.range * 0.5 },
          uGrassAmount: { value: this.settings.get('grassAmount', 0.85) },
          uGrassDensity: { value: this.settings.get('grassDensity', 24) },
          uBump: { value: this.settings.get('bumpStrength', 1.1) },
          uFogDensity: { value: this.settings.get('fogDensity', 0.0025) },
          uGrassColor: { value: new THREE.Color(0x6fae4a) },
          uGrassColor2: { value: new THREE.Color(0x3d7a34) },
          uDirtColor: { value: new THREE.Color(0x6b5638) },
          uRockColor: { value: new THREE.Color(0x7d8088) },
          uFogColor: { value: this.fogColor },
          uLightDir: { value: this.lightDir },
        },
      });

      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false; // these are camera-centered; avoid dropping rings
      this.group.add(mesh);
      this.rings.push({ mesh, outer, inner });
    }
  }

  private clear(): void {
    for (const ring of this.rings) {
      this.group.remove(ring.mesh);
      ring.mesh.geometry.dispose();
      (ring.mesh.material as THREE.Material).dispose();
    }
    this.rings = [];
  }
}