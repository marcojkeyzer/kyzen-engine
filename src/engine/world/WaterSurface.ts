import * as THREE from 'three';
import { WATER_REFLECTION_GLSL } from './WaterReflections';
import type { CloudLayer } from '../renderer/three/CloudLayer';
import { CLOUD_GLSL } from '../renderer/CloudGLSL';
import { HAZE_GLSL, SKY_GLSL } from '../renderer/AtmosphereGLSL';
import type { Settings } from '../settings/Settings';
import { islandProfile, LAND_FILL, LAKE_END, LAKE_START, TIDE_END, WATER_FIELD_GLSL, type waterUniforms } from './WaterField';

const VERTEX = /* glsl */ `
  out vec3 vWater;
  flat out float vInland;
  attribute vec2 aReach; // along, signed radius (positive if lake; zero for ocean)
  ${WATER_FIELD_GLSL}
  #include <common>
  #include <logdepthbuf_pars_vertex>
  void main(){
    vInland = float(aReach.y != 0.0);
    vWater = vec3(position.x, inlandLevel(aReach.x, abs(aReach.y), aReach.y > 0.0), position.z);
    gl_Position = projectionMatrix * viewMatrix * vec4(vWater, 1.0);
    #include <logdepthbuf_vertex>
  }
`;

const FRAGMENT = /* glsl */ `
  in vec3 vWater;
  flat in float vInland;
  out vec4 outColor;
  uniform vec3 uLightDir, uOceanColor, uInlandColor;
  uniform vec4 uWaterOptics; // clarity, waves, flow, foam
  uniform float uWaterTime;
  uniform vec2 uWaveRelief; // displacement (m), player wake multiplier
  uniform int uWakeCount;
  uniform vec4 uWake[6]; // world X/Z, contact height, start time
  ${WATER_FIELD_GLSL}
  ${SKY_GLSL}
  ${HAZE_GLSL}
  ${CLOUD_GLSL}
  ${WATER_REFLECTION_GLSL}
  #include <common>
  #include <logdepthbuf_pars_fragment>

  vec2 ripple(vec2 dir, vec2 p, float k, float speed, float footprint){
    float resolved = 1.0 - smoothstep(0.48, 2.2, k * footprint);
    return dir * (resolved * cos(k * dot(dir, p) + speed * uWaterTime));
  }

  vec3 swellHeight(vec2 p, vec2 direction, float frequency, float speed, float footprint){
    float resolved = 1.0 - smoothstep(0.55, 2.8, footprint * frequency);
    float phase = frequency * dot(p, direction) + speed * uWaterTime;
    return resolved * vec3(sin(phase), cos(phase) * direction * frequency);
  }

  vec3 wakeHeight(vec2 p, float level, float depth){
    vec3 wave = vec3(0.0);
    if (uWaveRelief.y <= 0.0 || depth > 4.2) return wave;
    for (int i = 0; i < 6; ++i) {
      if (i >= uWakeCount) break;
      vec4 contact = uWake[i];
      float age = uWaterTime - contact.w;
      if (age < 0.0 || age > 4.2 || contact.z > level + 0.38 || contact.z < level - 3.3) continue;
      vec2 from = p - contact.xy;
      float radius = length(from);
      float ring = radius - age * 2.25;
      if (abs(ring) > 1.75) continue;
      float fade = exp(-age * 0.77 - radius * 0.16) * (1.0 - smoothstep(0.54, 1.75, abs(ring)));
      float angle = 13.2 * ring;
      wave += 0.095 * fade * vec3(sin(angle), cos(angle) * 13.2 * from / max(radius, 0.10));
    }
    return uWaveRelief.y * wave;
  }

  void main(){
    vec2 p = vWater.xz;
    vec3 ray = vWater - cameraPosition;
    float distance = length(ray);
    vec3 view = -ray / max(distance, 0.001);
    vec4 field = waterField(p);
    float footprint = max(length(dFdx(p)), length(dFdy(p)));
    bool inland = vInland > 0.5;
    if (inland ? (field.y >= 0.0 || (uWaterTypes.x > 0.0 && field.x <= 0.0) || distance > uFogRange) : field.x > 0.0) discard;
    vec3 water = inland ? vec3(field.y, 0.0, field.z) : vec3(field.x, 1.0, 0.0);
    float depth = inland ? -waterBed(field.y, 0.0) : -waterBed(field.x, 1.0);
    if (!inland && field.y < 0.0) depth = mix(depth, max(depth, -waterBed(field.y, 0.0)), smoothstep(-160.0, 0.0, field.x));
    if (inland && uWaterTypes.x > 0.0) water.y = 1.0 - smoothstep(0.0, 330.0, field.x);
    float wind = uWaterOptics.y * mix(0.46 - 0.19 * water.z, 1.0, water.y);
    wind *= 1.0 - 0.70 * smoothstep(850.0, 5500.0, distance);
    vec2 waves = p + vec2(0.0, uWaterOptics.z * uWaterTime * (1.0 - max(water.y, water.z)));
    vec2 slope = vec2(0.0);
    if (wind > 0.0) {
      vec2 swell = waves + vec2(51.0, 63.0) * sin(vec2(dot(waves, vec2(0.008, -0.011)), dot(waves, vec2(0.012, 0.006))));
      // Wide, crossed wave groups read at a distance instead of straight
      // parallel contour lines; short ripples filter out with footprint.
      slope = 0.052 * ripple(vec2(0.57, 0.82), swell, mix(0.15, 0.031, water.y), 0.49, footprint)
        + 0.038 * ripple(vec2(-0.96, 0.28), swell, mix(0.31, 0.057, water.y), -0.63, footprint)
        + 0.075 * ripple(vec2(0.41, 0.91), waves, mix(0.74, 0.18, water.y), 0.96, footprint)
        + 0.058 * ripple(vec2(-0.63, 0.78), waves, mix(1.77, 0.51, water.y), -1.46, footprint)
        + 0.042 * ripple(vec2(0.91, 0.41), waves, 4.3, 2.66, footprint)
        + 0.027 * ripple(vec2(-0.23, -0.97), waves, 8.9, 3.54, footprint);
    }
    vec3 displacement = vec3(0.0);
    if (uWaveRelief.x > 0.0 && wind > 0.0 && distance < 1800.0) {
      // High displacement grows longer swells rather than stretching the
      // same short ripples vertically into a sawtooth.
      float period = 1.0 + 0.23 * max(0.0, uWaveRelief.x - 0.40);
      float rate = inversesqrt(period);
      displacement = 0.66 * swellHeight(waves, vec2(0.53, 0.85), mix(0.87, 0.29, water.y) / period, 1.16 * rate, footprint)
        + 0.24 * swellHeight(waves, vec2(-0.86, 0.51), mix(1.7, 0.61, water.y) / period, -1.58 * rate, footprint)
        + 0.10 * swellHeight(waves, vec2(0.78, -0.63), 3.9 / period, 2.18 * rate, footprint);
      displacement *= uWaveRelief.x * wind * (1.0 - smoothstep(400.0, 1800.0, distance));
    }
    displacement *= smoothstep(0.03, max(0.48, 0.90 * uWaveRelief.x * wind), depth);
    if (distance < 30.0 && uWakeCount > 0) displacement += wakeHeight(p, vWater.y, depth) * smoothstep(0.03, 0.48, depth);
    // Screen-space surface displacement along the viewing ray. Keep the
    // analytic shoreline fixed and limit the shift at grazing angles.
    float screenLimit = max(1.75, uWaveRelief.x * wind * 4.0);
    float shift = clamp(displacement.x / (-sign(view.y) * max(0.055, abs(view.y)) + 1e-6),
      -min(screenLimit, max(0.0, distance - 0.65)), screenLimit);
    vec3 surface = vWater - view * shift;
    vec3 n = normalize(vec3(slope.x * wind - displacement.y, 1.0, slope.y * wind - displacement.z));
    float nDotV = clamp(dot(n, view), 0.0, 1.0);
    float fresnel = 0.021 + 0.979 * pow(1.0 - nDotV, 5.0);
    vec3 reflectDir = reflect(-view, n);
    // Use a rough sky lookup and a separate broadened sun glint so the tiny
    // analytic sun disk cannot sparkle when wave normals become subpixel.
    float glint = max(0.0, dot(reflectDir, uLightDir));
    vec3 skyDir = normalize(reflectDir + vec3(0.0, 0.045, 0.0));
    vec3 sky = skyRadiance(skyDir, uLightDir) - sunDirect(uLightDir)
      * (2.0 * smoothstep(0.999975, 0.999989, max(0.0, dot(skyDir, uLightDir))));
    if (uCloudLook.x > 0.0 && fresnel > 0.035 && distance < 7000.0) {
      vec4 clouds = cloudVolume(surface, skyDir, CLOUD_REACH, uLightDir, 6);
      sky = mix(sky, clouds.rgb + sky * (1.0 - clouds.a), 1.0 - smoothstep(3500.0, 7000.0, distance));
    }
    if (uHasReflection && gl_FrontFacing && fresnel > 0.031) {
      vec4 reflection = waterReflection(surface, reflectDir, distance);
      sky = mix(sky, reflection.rgb, reflection.a);
    }
    float light = sunDaylight(uLightDir);
    vec3 deep = mix(uInlandColor, uOceanColor, water.y);
    vec3 sand = wetSandColor(water.y, 1.0, 0.53);
    float absorb = exp(-depth * mix(1.8, 0.14, uWaterOptics.x) / max(0.23, nDotV));
    if (absorb > 0.03) {
      // Broad color variation on the visible bed. Avoid animated caustic
      // noise or a second terrain sample under the water.
      float bed = sin(dot(p, vec2(0.22, 0.39)) + 2.0 * sin(p.x * 0.081)) * sin(dot(p, vec2(0.57, -0.14)));
      sand *= 1.0 + 0.13 * bed * (1.0 - smoothstep(1.0, 4.0, footprint));
    }
    vec3 body = mix(deep * (vec3(0.43, 0.78, 0.85) + 0.45 * light), sand * vec3(0.62, 0.79, 0.76), absorb)
      * mix(0.20, 1.0, light);
    vec3 color = mix(body, sky, fresnel);
    float gloss = mix(205.0, 51.0, clamp(wind * 0.70 + 0.12 * footprint, 0.0, 1.0));
    color += sunDirect(uLightDir) * (0.14 + 0.55 * fresnel) * pow(glint, gloss) * max(0.0, dot(n, uLightDir));
    if (uWaterOptics.w > 0.0 && depth < 1.25) {
      float shore = 1.0 - smoothstep(0.02, mix(0.36, 1.25, water.y), depth);
      float pulse = sin(water.x * 1.59 + uWaterTime * 1.58 + sin(dot(p, vec2(0.083, 0.067))));
      float streak = 0.5 + 0.5 * sin(dot(p, vec2(0.29, -0.47)) + uWaterTime);
      float foam = shore * smoothstep(0.28, 0.97, pulse * 0.8 + streak * 0.4);
      color = mix(color, vec3(0.74, 0.83, 0.82) * mix(0.22, 1.0, light),
        foam * uWaterOptics.w * mix(0.32 * (1.0 - water.z), 1.0, water.y) * (1.0 - smoothstep(0.45, 2.6, footprint)));
    }
    if (!gl_FrontFacing) color = deep * mix(0.30, 0.80, light);
    float visibility = hazeVisibility(ray, cameraPosition.y) * (1.0 - smoothstep(0.92, 1.0, distance / uFogRange));
    color = mix(uGlobalFogColor, color, visibility);
    #include <logdepthbuf_fragment>
    #ifdef USE_LOGDEPTHBUF
      if (shift != 0.0) {
        float eyeDepth = -(viewMatrix * vec4(surface, 1.0)).z;
        gl_FragDepth = log2(1.0 + max(eyeDepth, 0.0)) * logDepthBufFC * 0.5;
      }
    #endif
    outColor = linearToOutputTexel(vec4(color, 1.0));
  }
`;

/** One depth-tested draw, without a scene-color copy or a reflection render. */
export class WaterSurface {
  private readonly geometry = new THREE.BufferGeometry();
  private readonly material: THREE.ShaderMaterial;
  private readonly sheet: THREE.Mesh;
  private layoutKey = '';
  private revision = -1;
  private readonly wakes = Array.from({ length: 6 }, () => new THREE.Vector4(0, 0, 0, -100));
  private readonly lastStep = new THREE.Vector2(Infinity, Infinity);
  private stepTime = -100;
  private wasGrounded = false;

  constructor(private readonly settings: Settings, terrain: Record<string, THREE.IUniform>,
    private readonly field: ReturnType<typeof waterUniforms>) {
    const { uLightDir, uFogRange, uFogDensity, uHorizonHaze } = terrain;
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, side: THREE.DoubleSide, vertexShader: VERTEX, fragmentShader: FRAGMENT,
      uniforms: { ...field, uLightDir, uFogRange, uFogDensity, uHorizonHaze,
        uGlobalFogColor: terrain.uGlobalFogColor,
        uFogColor: terrain.uFogColor,
        uFogStrength: terrain.uFogStrength,
        uOceanColor: { value: new THREE.Color() }, uInlandColor: { value: new THREE.Color() },
        uWaterOptics: { value: new THREE.Vector4() }, uWaterTime: { value: 0 },
        uHasReflection: { value: false }, uOpaqueColor: { value: null }, uOpaqueDepth: { value: null },
        uReflection: { value: new THREE.Vector3() }, uReflectionLens: { value: new THREE.Vector4() },
        uWaveRelief: { value: new THREE.Vector2() }, uWake: { value: this.wakes }, uWakeCount: { value: 0 },
        uCloudShape: { value: new THREE.Vector4() }, uCloudLook: { value: new THREE.Vector4() },
        uCloudTravel: { value: new THREE.Vector2() } },
    });
    this.sheet = new THREE.Mesh(this.geometry, this.material);
    this.sheet.frustumCulled = false;
    this.sheet.visible = false;
  }

  update(eye: THREE.Vector3, range: number): void {
    const { x: enabled, z: spacing, w: seed } = this.field.uWaterLayout.value;
    const { x: sea, y: rivers, z: lakes } = this.field.uWaterTypes.value;
    const { x: riverWidth, y: lakeRadius, w: fullness } = this.field.uWaterShape.value;
    const ocean = sea > 0 && fullness < LAND_FILL;
    this.sheet.visible = enabled > 0 && (ocean || rivers > 0 || lakes > 0);
    if (!this.sheet.visible) return;
    const s = this.settings, u = this.material.uniforms;
    if (this.revision !== s.revision) {
      this.revision = s.revision;
      u.uOceanColor.value.setHex(s.get('waterOceanColor'));
      u.uInlandColor.value.setHex(s.get('waterInlandColor'));
      u.uWaterOptics.value.set(s.get('waterClarity'), s.get('waterWaves'), s.get('waterFlow'), s.get('waterFoam'));
      u.uWaveRelief.value.set(s.get('waterWaveRelief'), s.get('waterWakeStrength') / 100);
    }
    const step = 512;
    const x = Math.round(eye.x / step) * step, z = Math.round(eye.z / step) * step;
    const coverage = Math.min(1, fullness);
    const key = `${x}:${z}:${range}:${ocean}:${rivers}:${lakes}:${spacing}:${seed}:${riverWidth}:${lakeRadius}:${coverage}`;
    if (key === this.layoutKey) return;
    this.layoutKey = key;
    const reach = range + step;
    const minX = x - reach, maxX = x + reach, minZ = z - reach, maxZ = z + reach;
    const sheet: number[] = [], reaches: number[] = [];
    const quad = (width: number, z0: number, z1: number, cx: number, cz: number, c = 1, s = 0, radius = 0, lake = false) => {
      for (const [localX, localZ] of [[-width, z0], [-width, z1], [width, z0], [width, z0], [-width, z1], [width, z1]]) {
        const lx = radius ? localX * radius : localX, lz = radius ? localZ * radius : localZ;
        sheet.push(cx + c * lx - s * lz, 0, cz + s * lx + c * lz);
        reaches.push(radius ? localZ : 0, lake ? radius : -radius);
      }
    };
    // Ocean is two triangles. Inland quads bound only the parts of each
    // island that can be wet. A fixed number fit each catchment, no matter
    // how much detail the shader resolves on its banks.
    if (ocean) quad(reach + 4096, -reach - 4096, reach + 4096, x, z);
    if (lakes || rivers) for (let iz = Math.floor(minZ / spacing); iz <= Math.floor(maxZ / spacing); ++iz) {
      for (let ix = Math.floor(minX / spacing); ix <= Math.floor(maxX / spacing); ++ix) {
        const island = islandProfile(ix, iz, spacing, seed, coverage);
        const { radius, angle, variant } = island;
        const river = rivers && variant > 0.14, lake = lakes && variant > 0.29;
        if (!river && !lake) continue;
        const c = Math.cos(angle), s = Math.sin(angle);
        const band = (w: number, start: number, end: number) => quad(w, start, end, island.x, island.z, c, s, radius, !!lake);
        const channel = Math.min(riverWidth / radius, 0.14) * (0.59 + 0.46 * variant);
        const lakeWidth = lake ? 1.22 * Math.min(lakeRadius / radius, 0.33) : 0;
        const westEdge = 0.235;
        if (river) {
          band(westEdge + 2.3 * channel, -1.24, TIDE_END);
          band(westEdge + 1.09 * channel + (variant > 0.44 ? 0.11 : 0), TIDE_END, LAKE_START);
        }
        band(westEdge + Math.max(lakeWidth, river ? 1.09 * channel + (variant > 0.44 ? 0.52 : 0) : 0), LAKE_START, LAKE_END);
        if (river) band(westEdge + 1.09 * channel, LAKE_END, 0.79);
      }
    }
    const assign = (name: string, data: number[], stride: number) => {
      let attr = this.geometry.getAttribute(name) as THREE.BufferAttribute | undefined;
      if (!attr || attr.array.length < data.length) {
        const count = 2 ** Math.ceil(Math.log2(Math.max(6, data.length / stride)));
        attr = new THREE.BufferAttribute(new Float32Array(count * stride), stride).setUsage(THREE.DynamicDrawUsage);
        this.geometry.setAttribute(name, attr);
      }
      attr.array.set(data);
      attr.clearUpdateRanges();
      if (data.length) attr.addUpdateRange(0, data.length);
      attr.needsUpdate = true;
    };
    if (['position', 'aReach'].some((key) => {
      const attr = this.geometry.getAttribute(key);
      return attr && attr.count < sheet.length / 3;
    })) this.geometry.dispose();
    assign('position', sheet, 3);
    assign('aReach', reaches, 2);
    this.geometry.setDrawRange(0, sheet.length / 3);
  }

  trackPlayer(eye: THREE.Vector3, eyeHeight: number, grounded: boolean, time: number): void {
    const moving = Math.hypot(eye.x - this.lastStep.x, eye.z - this.lastStep.y) > 0.45;
    const landed = grounded && !this.wasGrounded;
    this.wasGrounded = grounded;
    if (!grounded || !(moving || landed) || time - this.stepTime < 0.13 || !this.sheet.visible || this.settings.get('waterWakeStrength') <= 0) return;
    this.stepTime = time;
    this.lastStep.set(eye.x, eye.z);
    const reuse = this.wakes.pop()!;
    this.wakes.unshift(reuse.set(eye.x, eye.z, eye.y - eyeHeight, time));
  }

  get needsReflection(): boolean {
    return this.sheet.visible && this.geometry.drawRange.count > 0 &&
      this.settings.get('waterSsr') > 0 && this.settings.get('waterSsrStrength') > 0;
  }

  setClouds(clouds: CloudLayer): void {
    Object.assign(this.material.uniforms, clouds.uniforms);
  }

  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, elapsed: number, reflection?: THREE.WebGLRenderTarget): void {
    if (!this.sheet.visible || !this.geometry.drawRange.count) return;
    const u = this.material.uniforms;
    u.uWaterTime.value = elapsed;
    u.uWakeCount.value = this.wakes.findIndex(wake => elapsed - wake.w > 4.2);
    if (u.uWakeCount.value < 0) u.uWakeCount.value = this.wakes.length;
    u.uHasReflection.value = !!reflection;
    u.uOpaqueColor.value = reflection?.texture ?? null;
    u.uOpaqueDepth.value = reflection?.depthTexture ?? null;
    if (reflection) {
      const proj = camera.projectionMatrix.elements;
      u.uReflectionLens.value.set(proj[0], proj[5], camera.near, Math.log2(camera.far + 1));
      u.uReflection.value.set(this.settings.get('waterSsrStrength') / 100, this.settings.get('waterSsrReach'), this.settings.get('waterSsrSteps'));
    }
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { renderer.render(this.sheet, camera); }
    finally { renderer.autoClear = autoClear; }
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
