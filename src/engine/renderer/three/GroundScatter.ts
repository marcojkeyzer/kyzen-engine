import * as THREE from 'three';
import type { Settings } from '../../settings/Settings';
import { BIOMES, biomeSettingKey } from '../../settings/Biomes';
import type { Terrain } from '../../world/Terrain';
import { treeRandom as random } from '../../world/ForestField';
import { SURFACE_DETAIL_GLSL } from '../SurfaceDetail';
import { BUSH_RELIEF_BASE, TREE_CAPTURE_GLSL, TREE_RELIEF_GLSL, treeReliefUniforms } from '../ssdm/TreeRelief';
import type { createTreeReliefTextures } from './TreeReliefTextures';
import { ScatterGroundCache, SCATTER_LOOKUP } from './ScatterGroundCache';
import { buildBushMesh } from './TreeAssets';

const BUSH_TILE = 24, BUSH_RANGE = 84, BUSH_PER_TILE = 4, SITE_STEP = 16;

const BUSH_VERTEX = /* glsl */ `
  attribute vec3 color;
  uniform highp sampler2D uScatterSites;
  uniform int uSiteBase;
  uniform vec3 uBushColor[${BIOMES.length}];
  uniform float uBushScale[${BIOMES.length}];
  uniform vec4 uBushWind;
  uniform vec2 uBushWindMotion;
  uniform float uTreeWindTime;
  varying vec3 vTint, vRay, vTreeRestRay, vTreeNormal;
  varying float vCaptureBend;
  flat varying int vBushBiome;
  flat varying vec4 vCaptureId;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  ${SCATTER_LOOKUP}
  ${TREE_CAPTURE_GLSL}

  void main(){
    int site = uSiteBase + gl_InstanceID;
    ivec2 texel = scatterTexel(site);
    vec4 ground = round(texelFetch(uScatterGround, texel, 0) * 255.0);
    if (ground.a < 0.5) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      #include <logdepthbuf_vertex>
      return;
    }
    vec4 candidate = texelFetch(uScatterSites, texel, 0);
    float roll = candidate.w;
    int biome = int(ground.a) - 1;
    float floorY = dot(ground.rgb, vec3(65536.0, 256.0, 1.0)) / 1024.0 - 8192.0;
    vec3 root = vec3(candidate.x, floorY, candidate.y);
    float angle = roll * 6.2831853 + fract(roll * 9.73) * 2.0;
    float scale = uBushScale[biome] * (0.72 + 0.55 * fract(roll * 15.17));
    mat2 turn = mat2(cos(angle), sin(angle), -sin(angle), cos(angle));
    vec3 local = position * scale;
    local.xz = turn * local.xz;
    vec4 wind = uBushWind;
    float phase = dot(root.xz, wind.xy) * wind.w - uTreeWindTime * uBushWindMotion.y;
    float gust = 0.58 + 0.27 * wind.z + (0.18 + 0.18 * wind.z) * sin(phase);
    float swayAmount = min(0.14, uBushWindMotion.x * scale * gust);
    float bendHeight = clamp(position.y * scale, 0.0, 1.2);
    vec2 sway = wind.xy * swayAmount * bendHeight;
    local.xz += sway;
    vec3 world = root + local;
    vec4 view = viewMatrix * vec4(world, 1.0);
    vRay = transpose(mat3(viewMatrix)) * view.xyz;
    vTreeRestRay = vRay - vec3(sway.x, 0.0, sway.y);
    vec3 n = normal;
    n.xz = turn * n.xz;
    vTreeNormal = normalize(n);
    vTint = color * uBushColor[biome] * (0.82 + 0.36 * fract(roll * 17.3));
    vBushBiome = biome;
    vCaptureBend = swayAmount * bendHeight;
    vCaptureId = vec4(float(${BUSH_RELIEF_BASE} + biome), float(site & 255), float((site >> 8) & 255), 128.0) / 255.0;
    gl_Position = projectionMatrix * view;
    #include <logdepthbuf_vertex>
  }
`;

const BUSH_FRAGMENT = /* glsl */ `
  uniform vec3 uLightDir;
  varying vec3 vTint, vRay, vTreeRestRay, vTreeNormal;
  varying float vCaptureBend;
  flat varying int vBushBiome;
  flat varying vec4 vCaptureId;
  layout(location = 0) out vec4 outColor;
  #include <logdepthbuf_pars_fragment>
  ${SURFACE_DETAIL_GLSL}
  ${TREE_RELIEF_GLSL}

  vec3 shadeBush(vec3 n, vec3 restDx, vec3 restDy){
    vec4 profile = uBushRelief[vBushBiome];
    float strength = smoothstep(0.002, 0.032, profile.x) * profile.w;
    if (strength <= 0.0) return vec3(1.0);
    mat3x2 project = treeReliefProjection(true);
    float footprint = max(length(project * restDx), length(project * restDy)) * profile.z;
    vec2 xz = surfaceDetailXZAtPhase(vTreeRestRay.xz, surfaceDetailPhase(cameraPosition.xz));
    vec2 point = project * vec3(xz.x, vTreeRestRay.y + cameraPosition.y, xz.y) * profile.z;
    vec4 grain = treeReliefMaterialLite(point, footprint, true);
    vec3 slope = treeReliefSlope(grain, true);
    slope -= n * dot(slope, n);
    vec3 textured = normalize(n - slope * 0.22);
    float lighting = max(dot(textured, uLightDir), 0.0) - max(dot(n, uLightDir), 0.0);
    float leafTone = smoothstep(0.18, 0.90, grain.g);
    float vein = smoothstep(0.58, 0.92, grain.g) * smoothstep(0.10, 0.72, grain.r);
    float margin = 1.0 - smoothstep(0.10, 0.55, grain.r);
    vec3 tint = mix(vec3(0.52, 0.67, 0.44), vec3(1.24, 1.17, 0.80), leafTone);
    tint *= mix(0.78, 1.12, smoothstep(0.05, 0.82, grain.r));
    tint += vec3(0.10, 0.13, 0.035) * vein - vec3(0.12, 0.10, 0.06) * margin;
    float back = pow(max(0.0, dot(normalize(vRay), uLightDir)), 3.0);
    vec3 sheen = vec3(0.28, 0.38, 0.11) * (back * 0.55);
    return max(vec3(0.45), vec3(1.0) + strength * (tint - 1.0 + 0.52 * lighting) + sheen);
  }

  void main(){
    vec3 n = normalize(vTreeNormal);
    vec3 restDx = dFdx(vTreeRestRay), restDy = dFdy(vTreeRestRay);
    vec3 relief = shadeBush(n, restDx, restDy);
    float ambient = mix(0.34, 0.69, 0.5 + 0.5 * n.y);
    float sun = max(dot(n, uLightDir), 0.0);
    vec3 color = vTint * relief * (ambient + sun * 0.48);
    #include <logdepthbuf_fragment>
    outColor = linearToOutputTexel(vec4(color, 1.0));
  }
`;

export class GroundScatter {
  readonly reliefUniforms = treeReliefUniforms();
  readonly bushWind = new THREE.Vector4();
  private readonly bushWindMotion = new THREE.Vector2();
  readonly bushGroup = new THREE.Group();
  private readonly bushCache: ScatterGroundCache;
  private readonly bushMesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private readonly bushColor: THREE.Color[] = BIOMES.map(() => new THREE.Color());
  private readonly bushScale = new Float32Array(BIOMES.length);
  private bushSites = new Float32Array(0);
  private bushCount = 0;
  private layoutKey = '';
  private settingsRevision = -1;
  private elevationRevision = -1;
  private dirty = true;

  constructor(private readonly settings: Settings, private readonly terrain: Terrain,
              textures: ReturnType<typeof createTreeReliefTextures>) {
    this.bushCache = new ScatterGroundCache({ ...terrain.surfaceUniforms(), uElevationRings: { value: terrain.elevationRings } });
    const bushGeometry = new THREE.InstancedBufferGeometry();
    const bushBase = buildBushMesh();
    bushGeometry.index = bushBase.index;
    for (const [key, attribute] of Object.entries(bushBase.attributes)) bushGeometry.setAttribute(key, attribute);
    bushGeometry.instanceCount = 0;
    const bushMaterial = new THREE.ShaderMaterial({
      vertexShader: BUSH_VERTEX, fragmentShader: BUSH_FRAGMENT, glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide,
      uniforms: {
        ...terrain.surfaceUniforms(),
        uScatterSites: { value: null }, uScatterGround: { value: this.bushCache.target.texture },
        uSiteBase: { value: 0 }, uBushColor: { value: this.bushColor }, uBushScale: { value: this.bushScale },
        uBushWind: { value: this.bushWind }, uBushWindMotion: { value: this.bushWindMotion }, uTreeWindTime: { value: 0 },
        uTreeRelief: this.reliefUniforms.uTreeRelief, uBushRelief: this.reliefUniforms.uBushRelief,
        uBarkReliefTexture: { value: textures.bark }, uLeafReliefTexture: { value: textures.leaf },
        uLeafReliefTexture2: { value: textures.leaf2 }, uLeafReliefTexture3: { value: textures.leaf3 },
      },
    });
    this.bushMesh = new THREE.Mesh(bushGeometry, bushMaterial);
    this.bushMesh.frustumCulled = false;
    this.bushMesh.visible = false;
    this.bushGroup.add(this.bushMesh);
    this.bushGroup.visible = false;
  }

  private siteKey(x: number, z: number): string {
    return `${Math.round(x / SITE_STEP)}:${Math.round(z / SITE_STEP)}:${this.settings.get('terrainSeed')}`;
  }

  private layoutBush(x: number, z: number, seed: number): void {
    const sites: number[] = [];
    const minX = Math.floor((x - BUSH_RANGE) / BUSH_TILE), maxX = Math.ceil((x + BUSH_RANGE) / BUSH_TILE);
    const minZ = Math.floor((z - BUSH_RANGE) / BUSH_TILE), maxZ = Math.ceil((z + BUSH_RANGE) / BUSH_TILE);
    for (let iz = minZ; iz < maxZ; iz++) for (let ix = minX; ix < maxX; ix++) {
      for (let i = 0; i < BUSH_PER_TILE; i++) {
        const wx = (ix + random(ix * 23 + i, iz * 31 + i, seed + 701 + i * 37)) * BUSH_TILE;
        const wz = (iz + random(ix * 29 + i, iz * 11 + i, seed + 811 + i * 41)) * BUSH_TILE;
        const dx = wx - x, dz = wz - z;
        if (dx * dx + dz * dz > BUSH_RANGE * BUSH_RANGE) continue;
        sites.push(wx, wz, 3, random(ix, iz, seed + 913 + i * 43));
      }
    }
    this.bushSites = new Float32Array(sites);
    this.bushCount = sites.length / 4;
    this.bushCache.setSites(this.bushSites, this.bushCount);
    this.bushMesh.geometry.instanceCount = this.bushCount;
    this.bushMesh.visible = this.bushCount > 0;
    this.bushGroup.visible = this.bushCount > 0;
  }

  private syncSettings(): void {
    if (this.settingsRevision === this.settings.revision) return;
    this.settingsRevision = this.settings.revision;
    const u = this.reliefUniforms.uBushRelief.value, s = this.settings;
    const angle = THREE.MathUtils.degToRad(s.get('windDirection', 65));
    const speed = s.get('windSpeed'), spatialRate = 2 * Math.PI / s.get('windGustScale', 23);
    this.bushWind.set(Math.sin(angle), Math.cos(angle), s.get('windGust', 0.75), spatialRate);
    this.bushWindMotion.set(0.13 * speed / (speed + 8) / Math.sqrt(s.get('windStiffness', 1)), spatialRate * speed * 0.78);
    for (let biome = 0; biome < BIOMES.length; biome++) {
      const get = (key: string, fallback: number) => this.settings.get(biomeSettingKey(biome, key), fallback);
      this.bushCache.bushAmount[biome] = get('bushAmount', 0.3);
      this.bushCache.bushMinUp[biome] = Math.cos(THREE.MathUtils.degToRad(get('bushMaxSlope', 42)));
      this.bushColor[biome].setHex(get('bushColor', 0x3f6035));
      this.bushScale[biome] = get('bushScale', 1);
      u[biome].set(get('bushLeafRelief', 0.62), 0, get('bushReliefDensity', 11), get('bushReliefShading', 1.25));
    }
    this.dirty = true;
  }

  update(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, windTime = 0): void {
    const eye = camera.position;
    const seed = this.settings.get('terrainSeed');
    const key = this.siteKey(eye.x, eye.z);
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      this.layoutBush(eye.x, eye.z, seed);
      this.dirty = true;
    }
    this.syncSettings();
    if (this.elevationRevision !== this.terrain.elevationRevision) {
      this.elevationRevision = this.terrain.elevationRevision;
      this.dirty = true;
    }
    if (this.dirty) {
      this.bushCache.refresh(renderer);
      this.dirty = false;
    }
    const bushMaterial = this.bushMesh.material;
    bushMaterial.uniforms.uScatterSites.value = this.bushCache.sitesTexture;
    bushMaterial.uniforms.uTreeWindTime.value = windTime;
  }

  get hasBushCapture(): boolean { return this.bushCount > 0; }

  /** Static bush geometry is drawn after SSDM, rather than captured into it. */
  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
    if (!this.hasBushCapture) return;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { renderer.render(this.bushGroup, camera); }
    finally { renderer.autoClear = autoClear; }
  }

  dispose(): void {
    this.bushMesh.geometry.dispose();
    this.bushMesh.material.dispose();
    this.bushCache.dispose();
  }
}
