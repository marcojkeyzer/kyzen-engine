import * as THREE from 'three';
import { biomeSettingKey } from '../../settings/Biomes';
import type { Settings } from '../../settings/Settings';
import { CLOUD_GLSL } from '../CloudGLSL';
import { SKY_GLSL } from '../AtmosphereGLSL';

const VERTEX = /* glsl */ `
  out vec2 vUv;
  out vec3 vRay;
  void main(){
    vec2 p = position.xy;
    vUv = p * 0.5 + 0.5;
    vec2 q = (p + projectionMatrix[2].xy) / vec2(projectionMatrix[0].x, projectionMatrix[1].y);
    vRay = transpose(mat3(viewMatrix)) * vec3(q, -1.0);
    gl_Position = vec4(p, 0.0, 1.0);
  }
`;
const SCENE_GLSL = /* glsl */ `
  in vec2 vUv;
  in vec3 vRay;
  out vec4 outColor;
  uniform highp sampler2D uOpaqueDepth;
  uniform float uCloudLogFar;
  ${SKY_GLSL}
  ${CLOUD_GLSL}
  float cloudSceneDistance(float rayLength){
    return (exp2(textureLod(uOpaqueDepth, vUv, 0.0).r * uCloudLogFar) - 1.0) * rayLength;
  }
`;

/** Half-resolution volume terminated by the resolved scene depth. Clouds
 * are higher than the highest allowed water, so blending after water is
 * correct whether viewed from on the ground or in flight. */
export class CloudLayer {
  readonly uniforms = {
    uCloudShape: { value: new THREE.Vector4() },
    uCloudLook: { value: new THREE.Vector4() },
    uCloudTravel: { value: new THREE.Vector2() },
  };
  private readonly sceneUniforms = {
    uOpaqueDepth: { value: null as THREE.DepthTexture | null },
    uCloudLogFar: { value: 0 },
    uCloudVolume: { value: null as THREE.Texture | null },
    uLightDir: { value: new THREE.Vector3() },
    ...this.uniforms,
  };
  private readonly triangle: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly volume: THREE.ShaderMaterial;
  private readonly composite: THREE.ShaderMaterial;
  private target?: THREE.WebGLRenderTarget;
  private revision = -1;

  constructor(private readonly settings: Settings) {
    const material = (fragment: string, transparent = false) => new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERTEX, fragmentShader: SCENE_GLSL + fragment,
      depthTest: false, depthWrite: false, transparent, uniforms: this.sceneUniforms,
    });
    this.volume = material(/* glsl */ `
      uniform vec3 uLightDir;
      void main(){
        float rayLength = length(vRay);
        outColor = cloudVolume(cameraPosition, vRay / rayLength, cloudSceneDistance(rayLength), uLightDir, int(uCloudLook.y));
      }
    `);
    this.composite = material(/* glsl */ `
      uniform sampler2D uCloudVolume;
      void main(){
        vec4 cloud = textureLod(uCloudVolume, vUv, 0.0);
        if (cloud.a < 0.004) discard;
        float rayLength = length(vRay);
        vec2 segment;
        // Don't bleed the low-resolution volume over nearer silhouettes.
        if (!cloudSegment(cameraPosition, vRay / rayLength, cloudSceneDistance(rayLength), segment)) discard;
        outColor = linearToOutputTexel(vec4(cloud.rgb / cloud.a, cloud.a));
      }
    `, true);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1,-1,0, 3,-1,0, -1,3,0], 3));
    this.triangle = new THREE.Mesh(geometry, this.volume);
    this.triangle.frustumCulled = false;
  }

  get enabled(): boolean { return this.uniforms.uCloudLook.value.x > 0; }

  update(delta = 0): void {
    const s = this.settings;
    if (s.revision !== this.revision) {
      this.revision = s.revision;
      const coverage = s.get('cloudCoverage');
      this.uniforms.uCloudShape.value.set(s.get('cloudBase'), s.get('cloudThickness'), s.get('cloudScale'), coverage);
      this.uniforms.uCloudLook.value.set(s.get('cloudsEnabled') > 0 && coverage > 0 ? s.get('cloudDensity') : 0, s.get('cloudSteps'), 0, 0);
      const az = THREE.MathUtils.degToRad(s.get('sunAzimuth'));
      const el = THREE.MathUtils.degToRad(s.get('sunElevation'));
      this.sceneUniforms.uLightDir.value.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    }
    if (!this.enabled || delta <= 0) return;
    // Prevailing wind comes from the fallback biome rather than changing
    // abruptly as the camera crosses a biome boundary. Integrate phase so
    // editing speed or direction never teleports the cloud field.
    const wind = (key: string) => s.get(biomeSettingKey(s.fallbackBiome, key));
    const angle = THREE.MathUtils.degToRad(wind('windDirection'));
    const travel = delta * wind('windSpeed') * s.get('cloudWindInfluence') / (100 * this.uniforms.uCloudShape.value.z);
    const phase = this.uniforms.uCloudTravel.value;
    const wrap = (n: number) => n - 8192 * Math.round(n / 8192);
    phase.set(wrap(phase.x + Math.sin(angle) * travel), wrap(phase.y + Math.cos(angle) * travel));
  }

  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, scene: THREE.WebGLRenderTarget): void {
    if (!this.enabled) return;
    const width = Math.ceil(scene.width / 2), height = Math.ceil(scene.height / 2);
    if (this.target?.width !== width || this.target.height !== height) {
      this.release();
      this.target = new THREE.WebGLRenderTarget(width, height, { depthBuffer: false });
    }
    this.sceneUniforms.uOpaqueDepth.value = scene.depthTexture;
    this.sceneUniforms.uCloudLogFar.value = Math.log2(camera.far + 1);
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      renderer.setRenderTarget(this.target);
      this.triangle.material = this.volume;
      renderer.render(this.triangle, camera);
      renderer.setRenderTarget(null);
      this.triangle.material = this.composite;
      this.sceneUniforms.uCloudVolume.value = this.target.texture;
      renderer.render(this.triangle, camera);
    } finally {
      renderer.setRenderTarget(null);
      renderer.autoClear = autoClear;
    }
  }

  release(): void {
    this.target?.dispose();
    this.target = undefined;
    this.sceneUniforms.uOpaqueDepth.value = this.sceneUniforms.uCloudVolume.value = null;
  }

  dispose(): void {
    this.release();
    this.volume.dispose();
    this.composite.dispose();
    this.triangle.geometry.dispose();
  }
}
