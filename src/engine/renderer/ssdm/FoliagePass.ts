import * as THREE from 'three';
import type { Settings } from '../../settings/Settings';

/** SSDM (D3): capture terrain RGB + foliage mask + depth, blit RGB/depth,
 * then depth-test a displaced, world-anchored screen grid over the result. */
const BLIT_VERTEX_GLSL = /* glsl */ `
  void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const BLIT_FRAGMENT_GLSL = /* glsl */ `
  uniform sampler2D uColor;
  uniform highp sampler2D uDepth;
  out vec4 fragColor;
  void main(){
    ivec2 px = ivec2(gl_FragCoord.xy);
    gl_FragDepth = texelFetch(uDepth, px, 0).r;
    fragColor = linearToOutputTexel(vec4(texelFetch(uColor, px, 0).rgb, 1.0));
  }
`;

const DEPTH_GLSL = /* glsl */ `
  uniform highp sampler2D uDepth;
  uniform float uLogDepthRange;
  // Inverse of Three's perspective logdepthbuf_fragment: z = log2(1+w)/range.
  float eyeDepth(float z){ return exp2(z * uLogDepthRange) - 1.0; }
`;

const NOISE_GLSL = /* glsl */ `
  float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
  float noise(vec2 p){
    vec2 i = floor(p), f = fract(p);
    vec2 w = f*f*(3.0-2.0*f);
    return mix(mix(hash(i), hash(i + vec2(1,0)), w.x),
               mix(hash(i + vec2(0,1)), hash(i + vec2(1,1)), w.x), w.y);
  }
`;

const VERTEX_GLSL = /* glsl */ `
  uniform sampler2D uColor;
  uniform mat4 uProjection;
  uniform mat4 uInvProjection;
  uniform mat4 uCameraWorld;
  uniform int uGuardPixels;
  uniform float uGrassHeight;
  uniform float uGrassDensity;
  varying vec2 vUv;
  varying vec3 vBaseN;
  varying vec3 vDisplacedRel;
  varying float vHeight;
  varying float vEyeDepth;
  varying float vHasSurface;
  #include <common>
  #include <logdepthbuf_pars_vertex>

  ${DEPTH_GLSL}
  ${NOISE_GLSL}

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
      if (hi == 0 || depthAt(clamp(sky + dir * hi, ivec2(0), limit)) >= 1.0) continue;
      int lo = 0;
      while (hi - lo > 1) {
        int mid = (lo + hi) / 2;
        if (depthAt(clamp(sky + dir * mid, ivec2(0), limit)) < 1.0) hi = mid;
        else lo = mid;
      }
      nearest = hi;
      best = clamp(sky + dir * hi, ivec2(0), limit);
    }
    return best;
  }

  vec3 viewPosition(ivec2 px, vec2 texel, float z){
    return ray((vec2(px) + 0.5) * texel) * eyeDepth(z);
  }

  void main(){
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
        vHasSurface = 0.0;
        vUv = uv;
        vBaseN = vec3(0.0, 1.0, 0.0);
        vDisplacedRel = vec3(0.0);
        vHeight = 0.0;
        vEyeDepth = 0.0;
        gl_Position = vec4(uv * 2.0 - 1.0, 1.0, 1.0);
        #include <logdepthbuf_vertex>
        return;
      }
      z = depthAt(px);
    }
    bool ridgeProxy = any(notEqual(px, original));
    vec2 center = (vec2(px) + 0.5) * texel;
    // The capture records texel centers. For a proxy, approach the edge of
    // that texel toward the sky, without crossing into an invalid sample.
    vec2 anchor = ridgeProxy ? center + 0.45 * sign(vec2(original - px)) * texel : uv;
    float depth = eyeDepth(z);
    vec3 gridRay = ray(anchor);
    vec3 up = vec3(0.0, 1.0, 0.0);
    mat3 cameraRotation = mat3(uCameraWorld);
    vec3 base = gridRay * depth;
    vec3 displacedRel = cameraRotation * base;
    vec3 N = up;
    float h = 0.0;
    float cover = 1.0 - texelFetch(uColor, px, 0).a;
    if (cover > 0.02) {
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
      displacedRel = cameraRotation * base;
      // Sample the same grass field at every distance. The screen grid
      // limits how many blades can be seen, but never changes their scale.
      vec2 xz = displacedRel.xz + uCameraWorld[3].xz;
      float roots = mix(noise(xz * 3.5), noise(xz * 9.0), 0.28);
      float tuft = mix(0.22, 1.0, smoothstep(0.28, 0.76, roots));
      vec2 grain = mat2(0.8, -0.6, 0.6, 0.8) * xz;
      float blade = noise(grain * vec2(1.0, 0.32) * uGrassDensity);
      vec2 lean = vec2(0.23, roots - 0.5);
      // A coarse face or seam can steer the relief but must not veto grass.
      float root = smoothstep(0.06, 0.72, cover);
      h = uGrassHeight * root * tuft * mix(0.64, 1.0, blade * blade);
      vec3 lift = normalize(mix(N, up, 0.75));
      displacedRel += lift * h + vec3(lean.x, 0.0, lean.y) * h;
    }

    vHasSurface = 1.0;
    vUv = anchor;
    vBaseN = N;
    vHeight = h;
    vEyeDepth = -base.z;
    vDisplacedRel = displacedRel;
    gl_Position = uProjection * vec4(transpose(cameraRotation) * displacedRel, 1.0);
    #include <logdepthbuf_vertex>
  }
`;

const FRAGMENT_GLSL = /* glsl */ `
  uniform sampler2D uColor;
  uniform float uGrassHeight;
  uniform float uGrassDensity;
  uniform float uFogDensity;
  uniform mat4 uCameraWorld;
  uniform vec3 uLightDir;
  varying vec2 vUv;
  varying vec3 vBaseN;
  varying vec3 vDisplacedRel;
  varying float vHeight;
  varying float vEyeDepth;
  varying float vHasSurface;
  out vec4 fragColor;
  #include <logdepthbuf_pars_fragment>

  ${DEPTH_GLSL}
  ${NOISE_GLSL}

  void main(){
    // Take derivatives in uniform control flow, before any fragment discards.
    vec3 dpdx = dFdx(vDisplacedRel), dpdy = dFdy(vDisplacedRel);
    if (vHeight < 0.002 || vHasSurface < 0.995) discard;
    float sourceZ = texture(uDepth, vUv).r;
    if (sourceZ >= 1.0) discard;
    float sourceDepth = eyeDepth(sourceZ);
    // The destination may be sky, but the displaced surface must be rooted
    // in terrain at the source. Reject bridges across unrelated layers.
    if (abs(sourceDepth - vEyeDepth) > 0.12 * sourceDepth + 0.06) discard;
    vec4 ground = texture(uColor, vUv);
    float root = smoothstep(0.04, 0.5, 1.0 - ground.a);
    if (root <= 0.0) discard;

    vec3 macroN = normalize(vBaseN);
    vec3 geo = cross(dpdx, dpdy);
    vec3 n = geo * inversesqrt(max(dot(geo, geo), 1e-20));
    if (dot(n, macroN) < 0.0) n = -n;
    float fogDist = length(vDisplacedRel.xz) * uFogDensity;
    float visibleRelief = root * smoothstep(0.002, 0.035, vHeight) * exp(-fogDist * fogDist);
    // Add only a change in lighting to the already lit and fogged capture.
    float lighting = max(dot(n, uLightDir), 0.0) - max(dot(macroN, uLightDir), 0.0);
    float tip = clamp(vHeight / max(uGrassHeight, 1e-4), 0.0, 1.0);
    vec3 bladeTint = mix(vec3(0.74, 0.80, 0.77), vec3(1.24, 1.14, 0.94), smoothstep(0.06, 0.70, tip));
    bladeTint *= 1.0 + 0.28 * lighting;
    // Leaf grain follows the raised surface at a fixed world scale.
    mat3x2 leafGrain = mat3x2(0.87, -0.16, -0.14, 0.08, 0.50, 0.28);
    vec2 grain = (leafGrain * (vDisplacedRel + uCameraWorld[3].xyz)) * uGrassDensity;
    bladeTint *= 1.0 + (noise(grain) - 0.5) * 0.32;
    vec3 color = ground.rgb * mix(vec3(1.0), bladeTint, visibleRelief);
    fragColor = linearToOutputTexel(vec4(color, 1.0));
    #include <logdepthbuf_fragment>
  }
`;

export class FoliagePass {
  private readonly fbo = new THREE.WebGLRenderTarget(1, 1, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
  });
  private readonly grid: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;
  private readonly blitMaterial: THREE.ShaderMaterial;
  private readonly blitQuad: THREE.Mesh;
  private readonly lightDir = new THREE.Vector3();
  private readonly savedClear = new THREE.Color();
  private lastAz = -1;
  private lastEl = -1;
  private gridCell = 0;

  constructor(private readonly settings: Settings) {
    this.blitMaterial = new THREE.ShaderMaterial({
      vertexShader: BLIT_VERTEX_GLSL,
      fragmentShader: BLIT_FRAGMENT_GLSL,
      depthTest: true, // WebGL can't write gl_FragDepth with the depth test disabled.
      depthFunc: THREE.AlwaysDepth,
      depthWrite: true,
      glslVersion: THREE.GLSL3,
      uniforms: { uColor: { value: this.fbo.texture }, uDepth: { value: this.fbo.depthTexture } },
    });
    this.blitQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blitMaterial);
    this.blitQuad.frustumCulled = false;

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_GLSL,
      fragmentShader: FRAGMENT_GLSL,
      glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide, // displaced triangles can fold over; no back-face holes
      uniforms: {
        uColor: { value: this.fbo.texture },
        uDepth: { value: this.fbo.depthTexture },
        uProjection: { value: new THREE.Matrix4() },
        uInvProjection: { value: new THREE.Matrix4() },
        uCameraWorld: { value: new THREE.Matrix4() },
        uLogDepthRange: { value: 1 },
        uGuardPixels: { value: 2 },
        uGrassHeight: { value: 0.35 },
        uGrassDensity: { value: 24 },
        uFogDensity: { value: 0.0012 },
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
    this.gridCell = 0; // rebuild lazily, only when relief is enabled
  }

  private rebuildGrid(cell: number): void {
    const cols = Math.ceil(this.fbo.width / cell), rows = Math.ceil(this.fbo.height / cell);
    this.grid.geometry.dispose();
    this.grid.geometry = new THREE.PlaneGeometry(2, 2, cols, rows);
    this.material.uniforms.uGuardPixels.value = cell;
    this.gridCell = cell;
  }

  private update(camera: THREE.PerspectiveCamera, height: number): void {
    camera.updateWorldMatrix(true, false);
    const u = this.material.uniforms;
    u.uProjection.value.copy(camera.projectionMatrix);
    u.uInvProjection.value.copy(camera.projectionMatrixInverse);
    u.uCameraWorld.value.copy(camera.matrixWorld);
    u.uLogDepthRange.value = Math.log2(camera.far + 1);
    u.uGrassHeight.value = height;
    u.uGrassDensity.value = this.settings.get('grassDensity', 24);
    u.uFogDensity.value = this.settings.get('fogDensity', 0.0012);

    const cell = Math.max(1, Math.round(this.settings.get('gridCell', 2)));
    if (cell !== this.gridCell) this.rebuildGrid(cell);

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

  /** Render the terrain capture, opaque color/depth blit, and depth-tested grid. */
  renderToScreen(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    const height = this.settings.get('grassHeight', 0.35);
    const drawGrid = this.grid.visible && height > 0 && this.settings.get('grassAmount', 0.85) > 0;
    if (drawGrid) this.update(camera, height);

    const prevAutoClear = renderer.autoClear;
    const prevAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.savedClear);
    renderer.autoClear = false;
    try {
      renderer.setRenderTarget(this.fbo);
      // Alpha 1 means no foliage where the scene does not draw terrain.
      renderer.setClearColor(scene.background instanceof THREE.Color ? scene.background : 0xbcd2e6, 1);
      renderer.clear(true, true, false);
      renderer.render(scene, camera);

      renderer.setRenderTarget(null);
      // The fullscreen pass replaces every pixel's color and depth.
      renderer.render(this.blitQuad, camera);
      if (drawGrid) renderer.render(this.grid, camera);
    } finally {
      renderer.setRenderTarget(null);
      renderer.setClearColor(this.savedClear, prevAlpha);
      renderer.autoClear = prevAutoClear;
    }
  }

  dispose(): void {
    this.fbo.dispose();
    this.material.dispose();
    this.blitMaterial.dispose();
    this.grid.geometry.dispose();
    this.blitQuad.geometry.dispose();
  }
}
