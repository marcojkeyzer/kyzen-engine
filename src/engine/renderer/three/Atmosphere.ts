import * as THREE from 'three';
import { BIOMES, biomeSettingKey } from '../../settings/Biomes';
import { DEFAULT_AIRBORNE_PARTICLES, MAX_BIOME_PARTICLE_DENSITY, type Settings } from '../../settings/Settings';
import { BIOME_GLSL, biomeUniforms, updateBiomeUniforms } from '../../world/BiomeField';
import { SKY_GLSL } from '../AtmosphereGLSL';
import { VIEW_WIND_SAMPLE_GLSL } from '../ViewWindPass';

const SKY_VERTEX = /* glsl */ `
  varying vec3 vRay;
  void main(){
    vec2 ray = (position.xy + projectionMatrix[2].xy) / vec2(projectionMatrix[0].x, projectionMatrix[1].y);
    vRay = transpose(mat3(viewMatrix)) * vec3(ray, -1.0);
    gl_Position = vec4(position.xy, 1.0, 1.0);
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  uniform vec3 uLightDir;
  varying vec3 vRay;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outMasks;
  layout(location = 2) out vec4 outBiome;
  ${SKY_GLSL}
  void main(){
    outColor = linearToOutputTexel(vec4(skyRadiance(normalize(vRay), uLightDir), 1.0));
    outMasks = vec4(0.0);
    outBiome = vec4(0.0);
  }
`;

const PARTICLES_PER_UNIT = 1700;

const PARTICLE_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uBufferHeight;
  uniform float uParticleAmount[${BIOMES.length}], uParticleSize[${BIOMES.length}],
                uParticleOpacity[${BIOMES.length}], uParticleDrift[${BIOMES.length}];
  uniform vec3 uParticleColor[${BIOMES.length}];
  attribute float aSeed;
  varying float vOpacity;
  varying vec3 vParticleColor;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  ${BIOME_GLSL}
  ${VIEW_WIND_SAMPLE_GLSL}
  void main(){
    const vec3 box = vec3(64.0, 24.0, 64.0);
    // Recycle a world-anchored field at the edges of the view volume.
    vec2 wind = viewWindTravel();
    vec3 drift = vec3(wind.x, mod(uTime * 0.06, box.y), wind.y);
    vec3 rel = mod(position + drift - cameraPosition + box * 0.5, box) - box * 0.5;
    mat3 rotation = mat3(viewMatrix);
    vec3 viewRoot = rotation * rel;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 1.0;
    vOpacity = 0.0;
    vParticleColor = vec3(0.0);
    // Skip biome classification and swirl for off-screen motes. Pad by the
    // maximum sway and point size so particles don't disappear at the edge.
    float depth = -viewRoot.z;
    float safeDepth = max(0.0, depth) + 1.2;
    float pad = 1.2 + safeDepth * 12.0 / (uBufferHeight * projectionMatrix[1].y);
    vec2 limit = safeDepth / vec2(projectionMatrix[0].x, projectionMatrix[1].y) + pad;
    if (depth < -1.2 || any(greaterThan(abs(viewRoot.xy), limit))) {
      #include <logdepthbuf_vertex>
      return;
    }
    int biome = worldBiome(rel.xz + cameraPosition.xz);
    vParticleColor = uParticleColor[biome];
    if (float(gl_VertexID) + 0.5 < uParticleAmount[biome] * ${PARTICLES_PER_UNIT}.0) {
      float phase = aSeed * 21.0;
      float t = uTime * uParticleDrift[biome];
      vec3 edge = abs(rel) / (box * 0.5);
      float fade = 1.0 - smoothstep(0.68, 1.0, max(max(edge.x, edge.y), edge.z));
      vec3 sway = vec3(sin(t * 0.84 + phase), sin(t * 1.21 + phase), cos(t * 0.59 + phase));
      vec3 view = viewRoot + rotation * (sway * vec3(0.7, 0.4, 0.7));
      vOpacity = uParticleOpacity[biome] * fade * smoothstep(1.0, 3.5, -view.z) * mix(0.30, 0.70, aSeed);
      float pixels = uParticleSize[biome] * mix(0.018, 0.047, aSeed)
                    * uBufferHeight * projectionMatrix[1].y * 0.5 / max(-view.z, 1.0);
      gl_PointSize = clamp(pixels, 1.0, 12.0);
      vOpacity *= min(pixels, 1.0);
      gl_Position = projectionMatrix * vec4(view, 1.0);
    }
    #include <logdepthbuf_vertex>
  }
`;

const PARTICLE_FRAGMENT = /* glsl */ `
  varying float vOpacity;
  varying vec3 vParticleColor;
  out vec4 outColor;
  #include <logdepthbuf_pars_fragment>
  void main(){
    float softDot = 1.0 - smoothstep(0.05, 0.5, length(gl_PointCoord - 0.5));
    float alpha = vOpacity * softDot;
    if (alpha < 0.004) discard;
    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(vParticleColor, alpha));
  }
`;

export class Atmosphere {
  readonly sky: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly particles: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private lastAz = NaN;
  private lastEl = NaN;
  private particleRevision = -1;

  constructor(private readonly settings: Settings) {
    this.sky = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SKY_VERTEX,
      fragmentShader: SKY_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      uniforms: { uLightDir: { value: new THREE.Vector3() } },
    }));
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -Infinity;

    const count = PARTICLES_PER_UNIT * MAX_BIOME_PARTICLE_DENSITY;
    const positions = new Float32Array(count * 3);
    const seeds = new Float32Array(count);
    let state = 12345;
    const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < count; i++) {
      positions.set([random() * 64, random() * 24, random() * 64], i * 3);
      seeds[i] = random();
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    geometry.setDrawRange(0, 0);
    this.particles = new THREE.Points(geometry, new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PARTICLE_VERTEX,
      fragmentShader: PARTICLE_FRAGMENT,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uViewWind: { value: null },
        uBufferHeight: { value: 1 },
        ...biomeUniforms(),
        uParticleAmount: { value: new Float32Array(BIOMES.length) },
        uParticleSize: { value: new Float32Array(BIOMES.length) },
        uParticleOpacity: { value: new Float32Array(BIOMES.length) },
        uParticleDrift: { value: new Float32Array(BIOMES.length) },
        uParticleColor: { value: BIOMES.map(() => new THREE.Color()) },
      },
    }));
    this.particles.frustumCulled = false;
  }

  update(elapsed: number): void {
    const s = this.settings;
    const az = s.get('sunAzimuth', 35), el = s.get('sunElevation', 55);
    if (az !== this.lastAz || el !== this.lastEl) {
      this.lastAz = az;
      this.lastEl = el;
      const a = THREE.MathUtils.degToRad(az), e = THREE.MathUtils.degToRad(el);
      const h = Math.cos(e);
      this.sky.material.uniforms.uLightDir.value.set(h * Math.sin(a), Math.sin(e), h * Math.cos(a));
    }
    const u = this.particles.material.uniforms;
    u.uTime.value = elapsed;
    if (this.particleRevision !== s.revision) {
      this.particleRevision = s.revision;
      const master = s.get('airborneParticles', DEFAULT_AIRBORNE_PARTICLES);
      updateBiomeUniforms(s, u);
      let maxAmount = 0;
      for (let biome = 0; biome < BIOMES.length; biome++) {
        if (!s.biomes[biome].active || (u.uBiomeScale.value <= 0 && biome !== u.uFallbackBiome.value)) continue;
        const get = (key: string, fallback: number) => s.get(biomeSettingKey(biome, key), fallback);
        const amount = get('particleOpacity', 0.65) > 0 ? Math.min(MAX_BIOME_PARTICLE_DENSITY, master * get('particleDensity', 1)) : 0;
        maxAmount = Math.max(maxAmount, amount);
        u.uParticleAmount.value[biome] = amount;
        u.uParticleOpacity.value[biome] = get('particleOpacity', 0.65);
        u.uParticleSize.value[biome] = get('particleSize', 1);
        u.uParticleDrift.value[biome] = get('particleDrift', 1);
        u.uParticleColor.value[biome].setHex(get('particleColor', 0xf8e5bb));
      }
      this.particles.geometry.setDrawRange(0, Math.floor(PARTICLES_PER_UNIT * maxAmount));
    }
  }

  renderParticles(renderer: THREE.WebGLRenderer, camera: THREE.Camera, bufferHeight: number, viewWind: THREE.Texture): void {
    const u = this.particles.material.uniforms;
    if (this.particles.geometry.drawRange.count === 0) return;
    u.uBufferHeight.value = bufferHeight;
    u.uViewWind.value = viewWind;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      // Use the final terrain + relief depth, and keep particles out of SSDM.
      renderer.render(this.particles, camera);
    } finally {
      renderer.autoClear = autoClear;
    }
  }

  dispose(): void {
    this.sky.removeFromParent();
    this.sky.geometry.dispose();
    this.sky.material.dispose();
    this.particles.geometry.dispose();
    this.particles.material.dispose();
  }
}
