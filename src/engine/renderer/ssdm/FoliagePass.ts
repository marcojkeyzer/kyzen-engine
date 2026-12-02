import * as THREE from 'three';
import type { Settings } from '../../settings/Settings';

/**
 * Screen-Space Displacement Mapping (SSDM) foliage pass — Milestone 2 (D3).
 *
 * Step 1 (capture): the terrain is rendered into an offscreen color+depth target.
 * Step 2 (foliage): a fullscreen fragment pass reconstructs each pixel's world
 * position from depth, then raymarches a WORLD-ANCHORED procedural grass density
 * field upward through a grass shell [base, base + height]. Where the field
 * crosses threshold a "blade" pixel is emitted (height-shaded) instead of bare
 * terrain. Because the field is anchored in 3D world space, grass stays put as
 * the camera moves / LOD changes (D3). No foliage triangles are generated.
 *
 * This first cut does not yet write perturbed depth (so blades don't occlude
 * dynamic objects); that's the next refinement. Tile classification / distance-
 * adaptive steps come after (M3).
 */
const NOISE3_GLSL = /* glsl */ `
  float hash(vec3 p){ return fract(sin(dot(p, vec3(12.9898,78.233,37.719)))*43758.5453123); }
  float noise(vec3 p){
    vec3 i = floor(p); vec3 f = fract(p);
    vec3 u = f*f*(3.0-2.0*f);
    return mix(
      mix(mix(hash(i+vec3(0,0,0)),hash(i+vec3(1,0,0)),u.x),
          mix(hash(i+vec3(0,1,0)),hash(i+vec3(1,1,0)),u.x),u.y),
      mix(mix(hash(i+vec3(0,0,1)),hash(i+vec3(1,0,1)),u.x),
          mix(hash(i+vec3(0,1,1)),hash(i+vec3(1,1,1)),u.x),u.y),u.z);
  }
  float fbm(vec3 p){
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 5; i++){ v += a*noise(p); p *= 2.03; a *= 0.5; }
    return v;
  }
`;

const VERTEX_GLSL = /* glsl */ `
  varying vec2 vUv;
  void main(){
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const FRAGMENT_GLSL = /* glsl */ `
  precision highp float;
  uniform sampler2D uColor;
  uniform sampler2D uDepth;
  uniform mat4 uInvViewProj;
  uniform vec3 uCam;
  uniform float uGrassHeight;
  uniform float uGrassDensity;
  uniform float uGrassAmount;
  uniform float uFogDensity;
  uniform vec3 uGrassColor1;
  uniform vec3 uGrassColor2;
  uniform vec3 uFogColor;
  varying vec2 vUv;

  ${NOISE3_GLSL}

  vec3 reconstructWorld(vec2 uv, out float ndc){
    float d = texture(uDepth, uv).r;
    ndc = d;
    vec4 clip = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
    vec4 wp = uInvViewProj * clip;
    return wp.xyz / wp.w;
  }

  // World-anchored grass density: blade cells (3D) gated by a low-freq 2D cover.
  float grassField(vec3 p, vec2 xz){
    float blades = fbm(p * uGrassDensity);
    float cover = smoothstep(0.42, 0.68, fbm(vec3(xz * uGrassDensity * 0.35, 0.0))) * uGrassAmount;
    return blades * cover;
  }

  void main(){
    float ndc;
    vec3 base = reconstructWorld(vUv, ndc);
    if (ndc >= 0.99999) { gl_FragColor = vec4(texture(uColor, vUv).rgb, 1.0); return; }

    vec3 albedo = texture(uColor, vUv).rgb;
    vec3 ray = normalize(base - uCam);
    float H = uGrassHeight;
    const int STEPS = 12;
    float hit = -1.0;
    for (int i = 0; i < STEPS; i++){
      float t = H * (float(i) + 0.5) / float(STEPS);
      vec3 p = base + ray * t;
      if (grassField(p, p.xz) > 0.5){ hit = t; break; }
    }

    float dist = length(base - uCam);
    float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    vec3 col;
    if (hit >= 0.0){
      float hh = hit / H;
      vec3 g = mix(uGrassColor2, uGrassColor1, hh);
      g *= 0.55 + 0.45 * hh; // self-shadow darker near the base
      col = mix(g, uFogColor, fog);
    } else {
      col = mix(albedo, uFogColor, fog);
    }
    gl_FragColor = vec4(col, 1.0);
  }
`;

export class FoliagePass {
  private fbo!: THREE.WebGLRenderTarget;
  private readonly quad: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;
  private readonly invViewProj = new THREE.Matrix4();

  constructor(private readonly settings: Settings) {
    this.fbo = this.makeFbo(1, 1);

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL,
      fragmentShader: FRAGMENT_GLSL,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uColor: { value: null },
        uDepth: { value: null },
        uInvViewProj: { value: new THREE.Matrix4() },
        uCam: { value: new THREE.Vector3() },
        uGrassHeight: { value: 0.35 },
        uGrassDensity: { value: 24 },
        uGrassAmount: { value: 0.85 },
        uFogDensity: { value: 0.0025 },
        uGrassColor1: { value: new THREE.Color(0x7fbf49) },
        uGrassColor2: { value: new THREE.Color(0x3f7228) },
        uFogColor: { value: new THREE.Color(0xbcd2e6) },
      },
    });

    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.quad.frustumCulled = false;
  }

  resize(width: number, height: number): void {
    this.fbo.dispose();
    this.fbo = this.makeFbo(Math.max(1, width), Math.max(1, height));
  }

  /** Update uniforms from the camera + live settings. Call every frame. */
  update(camera: THREE.Camera): void {
    // invVP = view^-1 * proj^-1 = world matrix * proj^-1 (view derived from world).
    this.invViewProj
      .copy(camera.matrixWorld)
      .multiply(camera.projectionMatrixInverse);

    const u = this.material.uniforms;
    u.uInvViewProj.value.copy(this.invViewProj);
    u.uCam.value.copy(camera.position);
    u.uGrassHeight.value = this.settings.get('grassHeight', 0.35);
    u.uGrassDensity.value = this.settings.get('grassDensity', 24);
    u.uGrassAmount.value = this.settings.get('grassAmount', 0.85);
    u.uFogDensity.value = this.settings.get('fogDensity', 0.0025);
    (u.uGrassColor1.value as THREE.Color).setHex(0x7fbf49);
    (u.uGrassColor2.value as THREE.Color).setHex(0x3f7228);
  }

  /** Render the scene to FBO, then composite the foliage pass to the screen. */
  renderToScreen(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    this.update(camera);

    // Pass 1: capture terrain (color + depth).
    this.material.uniforms.uColor.value = this.fbo.texture;
    this.material.uniforms.uDepth.value = this.fbo.depthTexture;
    renderer.setRenderTarget(this.fbo);
    renderer.render(scene, camera);

    // Pass 2: screen-space foliage composite.
    renderer.setRenderTarget(null);
    renderer.render(this.quad, camera);
  }

  dispose(): void {
    this.fbo.dispose();
    this.material.dispose();
    this.quad.geometry.dispose();
  }

  private makeFbo(w: number, h: number): THREE.WebGLRenderTarget {
    const target = new THREE.WebGLRenderTarget(w, h, {
      depthTexture: new THREE.DepthTexture(w, h),
      depthBuffer: true,
    });
    target.texture.minFilter = THREE.NearestFilter;
    target.texture.magFilter = THREE.NearestFilter;
    const depth = target.depthTexture;
    if (depth) {
      depth.minFilter = THREE.NearestFilter;
      depth.magFilter = THREE.NearestFilter;
    }
    return target;
  }
}