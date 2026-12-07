import * as THREE from 'three';
import { BIOMES, biomeSettingKey } from '../settings/Biomes';
import type { Settings } from '../settings/Settings';
import { BIOME_GLSL, biomeUniforms, updateBiomeUniforms } from '../world/BiomeField';

// Horizontal particle travel is stored as two wrapped 24-bit fractions in
// RGBA8, so the pass doesn't require floating-point framebuffer support.
const PACK_TRAVEL_GLSL = /* glsl */ `
  float unpackTravel(vec3 packedBytes){
    return dot(round(packedBytes * 255.0), vec3(65536.0, 256.0, 1.0)) / 16777216.0;
  }
`;

export const VIEW_WIND_SAMPLE_GLSL = /* glsl */ `
  uniform sampler2D uViewWind;
  int viewWindBiome(){ return int(round(texelFetch(uViewWind, ivec2(0), 0).a * 255.0)); }

  ${PACK_TRAVEL_GLSL}
  vec2 viewWindTravel(){
    return 64.0 * vec2(unpackTravel(texelFetch(uViewWind, ivec2(0), 0).rgb),
                       unpackTravel(texelFetch(uViewWind, ivec2(1, 0), 0).rgb));
  }
`;

const FRAGMENT = /* glsl */ `
  uniform vec2 uViewXZ;
  uniform float uDelta;
  uniform bool uHasPrevious;
  uniform sampler2D uPrevious;
  uniform vec2 uVelocity[${BIOMES.length}];
  out vec4 outColor;

  ${BIOME_GLSL}
  ${PACK_TRAVEL_GLSL}

  void main(){
    // Local overlap patches shouldn't flip the whole view's wind. Use the
    // dominant region at the camera, not the interleaved patch underfoot.
    BiomeZone zone = worldBiomeZone(uViewXZ);
    int biome = zone.primary;
    int axis = int(gl_FragCoord.x);
    float old = uHasPrevious ? unpackTravel(texelFetch(uPrevious, ivec2(axis, 0), 0).rgb) : 0.0;
    float n = floor(fract(old + uDelta * uVelocity[biome][axis] / 64.0) * 16777216.0);
    vec3 bytes = vec3(floor(n / 65536.0), floor(mod(n, 65536.0) / 256.0), mod(n, 256.0));
    outColor = vec4(bytes, float(biome)) / 255.0;
  }
`;

/** Resolve wind once per view on the GPU, using the exact terrain biome field.
 * Ping-pong particle travel so changing wind never teleports the particles. */
export class ViewWindPass {
  private readonly targets = [0, 1].map(() => new THREE.WebGLRenderTarget(2, 1, {
    depthBuffer: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  }));
  private readonly material = new THREE.ShaderMaterial({
    vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: FRAGMENT,
    glslVersion: THREE.GLSL3,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      ...biomeUniforms(),
      uViewXZ: { value: new THREE.Vector2() },
      uDelta: { value: 0 },
      uHasPrevious: { value: false },
      uPrevious: { value: null },
      uVelocity: { value: BIOMES.map(() => new THREE.Vector2()) },
    },
  });
  private readonly mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
  private readonly worldPosition = new THREE.Vector3();
  private revision = -1;
  private current = 0;

  constructor(private readonly settings: Settings) { this.mesh.frustumCulled = false; }

  get texture(): THREE.Texture { return this.targets[this.current].texture; }

  update(renderer: THREE.WebGLRenderer, camera: THREE.Camera, delta: number): void {
    const u = this.material.uniforms;
    const { x, z } = camera.getWorldPosition(this.worldPosition);
    const changed = this.revision !== this.settings.revision;
    if (!changed && delta <= 0 && u.uViewXZ.value.x === x && u.uViewXZ.value.y === z) return;
    if (changed) {
      updateBiomeUniforms(this.settings, u);
      for (let i = 0; i < BIOMES.length; i++) {
        const angle = THREE.MathUtils.degToRad(this.settings.get(biomeSettingKey(i, 'windDirection'), 65));
        const speed = 0.55 + 0.24 * this.settings.get(biomeSettingKey(i, 'windSpeed'));
        u.uVelocity.value[i].set(Math.sin(angle) * speed, Math.cos(angle) * speed);
      }
    }
    u.uViewXZ.value.set(x, z);
    u.uDelta.value = delta;
    u.uHasPrevious.value = this.revision >= 0;
    u.uPrevious.value = this.texture;
    const next = 1 - this.current;
    const previousTarget = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(this.targets[next]);
      renderer.render(this.mesh, camera);
      this.current = next;
      this.revision = this.settings.revision;
    } finally {
      renderer.setRenderTarget(previousTarget);
    }
  }

  dispose(): void {
    this.targets.forEach((target) => target.dispose());
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
