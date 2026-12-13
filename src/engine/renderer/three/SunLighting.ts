import * as THREE from 'three';
import type { Settings } from '../../settings/Settings';
import { elevationKey, TERRAIN_FIELD_GLSL, type Terrain } from '../../world/Terrain';
import { SKY_GLSL } from '../AtmosphereGLSL';
import { SUN_SHADOW_GLSL } from '../SunlightGLSL';
import type { Forest } from './Forest';

const QUALITY = [
  { nearSize: 512, farSize: 768, nearCells: 112, farCells: 176, nearStep: 36, farStep: 288, slices: 8 },
  { nearSize: 768, farSize: 1024, nearCells: 176, farCells: 256, nearStep: 24, farStep: 192, slices: 12 },
  { nearSize: 1536, farSize: 2048, nearCells: 264, farCells: 384, nearStep: 12, farStep: 144, slices: 18 },
] as const;

class SunCascade {
  readonly target: THREE.WebGLRenderTarget;
  readonly camera: THREE.OrthographicCamera;
  readonly ground: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  key = '';

  constructor(size: number, half: number, readonly depth: number, private readonly groundExtent: number,
              private cells: number, uniforms: Record<string, THREE.IUniform>) {
    this.target = new THREE.WebGLRenderTarget(size, size, {
      stencilBuffer: false, depthTexture: new THREE.DepthTexture(size, size, THREE.UnsignedIntType),
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });
    this.camera = new THREE.OrthographicCamera(-half, half, half, -half, 1, 2 * depth);
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(2 * groundExtent, 2 * groundExtent, cells, cells), new THREE.ShaderMaterial({
      uniforms, glslVersion: THREE.GLSL3, side: THREE.DoubleSide, colorWrite: false,
      vertexShader: /* glsl */ `
        ${TERRAIN_FIELD_GLSL}
        void main(){
          vec2 xz = position.xy + modelMatrix[3].xz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position.x, elevation(xz), position.y, 1.0);
        }`,
      fragmentShader: 'out vec4 outColor; void main(){ outColor = vec4(1.0); }',
    }));
    this.ground.frustumCulled = false;
  }

  configure(size: number, half: number, cells: number): void {
    if (this.target.width !== size) {
      this.target.setSize(size, size);
      this.key = '';
    }
    if (this.camera.right !== half) {
      this.camera.left = this.camera.bottom = -half;
      this.camera.right = this.camera.top = half;
      this.camera.updateProjectionMatrix();
      this.key = '';
    }
    if (this.cells !== cells) {
      this.ground.geometry.dispose();
      this.ground.geometry = new THREE.PlaneGeometry(2 * this.groundExtent, 2 * this.groundExtent, cells, cells);
      this.cells = cells;
      this.key = '';
    }
  }

  draw(renderer: THREE.WebGLRenderer, focus: THREE.Vector3, sun: THREE.Vector3, matrix: THREE.Matrix4, forest?: Forest): void {
    this.camera.position.copy(focus).addScaledVector(sun, this.depth);
    this.camera.up.set(0, Math.abs(sun.y) > 0.98 ? 0 : 1, Math.abs(sun.y) > 0.98 ? 1 : 0);
    this.camera.lookAt(focus);
    this.camera.updateMatrixWorld();
    matrix.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    this.ground.position.set(focus.x, 0, focus.z);
    renderer.setRenderTarget(this.target);
    renderer.clear(false, true, false);
    renderer.render(this.ground, this.camera);
    forest?.renderShadow(renderer, this.camera);
  }

  dispose(): void {
    this.target.dispose();
    this.ground.geometry.dispose();
    this.ground.material.dispose();
  }
}

/** Wide terrain-only shadows catch mountains outside the view. The inner map
 * also draws alpha-cutout trees, and supplies occlusion for local light shafts. */
export class SunLighting {
  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly near: SunCascade;
  private readonly far: SunCascade;
  private readonly focus = new THREE.Vector3();
  private readonly shafts: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private readonly view = new THREE.Vector3();
  private landscapeKey = '';
  private settingsRevision = -1;

  constructor(private readonly settings: Settings, terrain: Terrain) {
    this.uniforms = terrain.surfaceUniforms();
    const { nearSize, farSize, nearCells, farCells } = QUALITY[1];
    this.near = new SunCascade(nearSize, 235, 1000, 792, nearCells, this.uniforms);
    this.far = new SunCascade(farSize, 6600, 15000, 13824, farCells, this.uniforms);
    this.uniforms.uSunNearDepth.value = this.near.target.depthTexture;
    this.uniforms.uSunFarDepth.value = this.far.target.depthTexture;
    const quad = new THREE.PlaneGeometry(2, 2);
    const slices = new THREE.InstancedBufferGeometry();
    slices.index = quad.index;
    slices.setAttribute('position', quad.attributes.position);
    slices.instanceCount = QUALITY[1].slices;
    quad.dispose();
    this.shafts = new THREE.Mesh(slices, new THREE.ShaderMaterial({
      uniforms: { ...this.uniforms, uShaftStrength: { value: 0 }, uShaftSlices: { value: QUALITY[1].slices } }, glslVersion: THREE.GLSL3,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        out vec3 vWorld;
        out float vStep;
        uniform float uShaftSlices;
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main(){
          // Draw view-aligned fog slices into the existing scene depth. A
          // trunk or the ground stops accumulation behind its surface.
          float t = (float(gl_InstanceID) + 0.5) / uShaftSlices;
          float d = 2.0 + 125.0 * t * t;
          vStep = 250.0 * t / uShaftSlices;
          vec3 p = vec3(position.xy * d / vec2(projectionMatrix[0][0], projectionMatrix[1][1]), -d);
          vWorld = cameraPosition + transpose(mat3(viewMatrix)) * p;
          gl_Position = projectionMatrix * vec4(p, 1.0);
          #include <logdepthbuf_vertex>
        }`,
      fragmentShader: /* glsl */ `
        in vec3 vWorld;
        in float vStep;
        uniform vec3 uLightDir;
        uniform float uShaftStrength, uFogDensity;
        out vec4 outColor;
        #include <logdepthbuf_pars_fragment>
        ${SKY_GLSL}
        ${SUN_SHADOW_GLSL}
        void main(){
          vec3 ray = vWorld - cameraPosition;
          float facing = max(0.0, dot(normalize(ray), uLightDir));
          float cone = pow(facing, 7.0);
          if (cone < 0.025) discard;
          // One depth lookup per intersecting cascade is enough for a fog
          // integral; successive slices already sample different texels.
          float visibility = sunOcclusionVisibility(vWorld, false);
          if (visibility < 0.01) discard;
          float fog = clamp(0.22 + 270.0 * uFogDensity, 0.0, 1.0);
          float alpha = visibility * cone * fog * uShaftStrength * vStep * 0.020 * exp(-length(ray) * 0.012);
          #include <logdepthbuf_fragment>
          outColor = vec4(linearToOutputTexel(vec4(sunDirect(uLightDir) * 0.56, 1.0)).rgb, alpha);
        }`,
    }));
    this.shafts.frustumCulled = false;
  }

  update(renderer: THREE.WebGLRenderer, camera: THREE.Camera, forest?: Forest): void {
    const u = this.uniforms;
    const sun: THREE.Vector3 = u.uLightDir.value;
    const s = this.settings;
    const quality = s.get('sunShadowQuality', 1);
    const profile = QUALITY[quality] ?? QUALITY[1];
    u.uShadowStrength.value = s.get('sunShadowStrength', 150) / 100;
    u.uShadowFarEnabled.value = s.get('sunShadowTerrain', 1) > 0;
    u.uShadowFiltered.value = quality > 0;
    const shaftsVisible = s.get('sunShafts', 0.7) > 0 && this.canSeeShafts(camera, sun);
    u.uShadowsReady.value = s.get('sunShadows', 1) > 0 && sun.y > 0.005 && (u.uShadowStrength.value > 0 || shaftsVisible);
    if (!u.uShadowsReady.value) return;
    if (this.settingsRevision !== s.revision) {
      this.settingsRevision = s.revision;
      this.landscapeKey = elevationKey(u);
    }
    const reach = s.get('sunShadowRange', 235);
    const trees = s.get('sunShadowTrees', 1) > 0 ? forest : undefined;
    this.near.configure(profile.nearSize, reach, profile.nearCells);
    u.uSunNearReach.value = reach;
    if (u.uShadowFarEnabled.value) this.far.configure(profile.farSize, 6600, profile.farCells);
    this.shafts.geometry.instanceCount = profile.slices;
    this.shafts.material.uniforms.uShaftSlices.value = profile.slices;
    const previous = renderer.getRenderTarget(), autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      const eye = camera.position;
      for (const [map, stride, uniform] of [[this.far, profile.farStep, 'uSunFarMatrix'],
        [this.near, Math.round(profile.nearStep * Math.min(1, reach / 235)), 'uSunNearMatrix']] as const) {
        if (map === this.far && !u.uShadowFarEnabled.value) continue;
        this.focus.copy(eye).divideScalar(stride).round().multiplyScalar(stride);
        const casters = map === this.near ? trees : undefined;
        if (map === this.near) u.uSunNearCenter.value.set(this.focus.x, this.focus.z);
        const key = `${this.focus.toArray()}:${sun.toArray()}:${this.landscapeKey}:${casters?.shadowSceneKey ?? ''}`;
        if (key === map.key) continue;
        map.draw(renderer, this.focus, sun, u[uniform].value, casters);
        map.key = key;
      }
    } finally {
      if (renderer.getRenderTarget() !== previous) renderer.setRenderTarget(previous);
      renderer.autoClear = autoClear;
    }
  }

  private canSeeShafts(camera: THREE.Camera, sun: THREE.Vector3): boolean {
    return sun.y < 0.75 && camera.getWorldDirection(this.view).dot(sun) >= 0.2;
  }

  renderShafts(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    const strength = this.settings.get('sunShafts', 0.7);
    const sun: THREE.Vector3 = this.uniforms.uLightDir.value;
    if (!this.uniforms.uShadowsReady.value || strength <= 0 || !this.canSeeShafts(camera, sun)) return;
    this.shafts.material.uniforms.uShaftStrength.value = strength * (1 - THREE.MathUtils.smoothstep(sun.y, 0.28, 0.75));
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { renderer.render(this.shafts, camera); }
    finally { renderer.autoClear = autoClear; }
  }

  dispose(): void {
    this.near.dispose();
    this.far.dispose();
    this.shafts.geometry.dispose();
    this.shafts.material.dispose();
  }
}
