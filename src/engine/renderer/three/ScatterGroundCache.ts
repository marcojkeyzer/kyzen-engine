import * as THREE from 'three';
import { BIOMES } from '../../settings/Biomes';
import { BIOME_GLSL } from '../../world/BiomeField';
import { FOREST_FIELD_GLSL } from '../../world/ForestField';
import { HORIZON_STITCH_FACTOR, PLANTING_SURFACE_GLSL, TERRAIN_FIELD_GLSL, TERRAIN_MATERIAL_GLSL, TERRAIN_STITCH_GLSL } from '../../world/Terrain';

export const SCATTER_WIDTH = 256;
export const SCATTER_LOOKUP = /* glsl */ `
  uniform sampler2D uScatterGround;
  ivec2 scatterTexel(int id){ return ivec2(id % ${SCATTER_WIDTH}, id / ${SCATTER_WIDTH}); }
`;

const FRAGMENT = /* glsl */ `
  uniform sampler2D uScatterSites;
  uniform int uScatterCount;
  uniform vec4 uElevationRings[7];
  uniform vec4 uScatterAmount[${BIOMES.length}]; // rocks, sticks, mushrooms, overall
  uniform float uBushAmount[${BIOMES.length}];
  uniform float uBushMinUp[${BIOMES.length}];
  uniform bool uHorizonTerrain;
  uniform vec3 uBiomeGrass[${BIOMES.length}];
  out vec4 outColor;
  ${BIOME_GLSL}
  ${FOREST_FIELD_GLSL}
  ${TERRAIN_FIELD_GLSL}
  ${TERRAIN_MATERIAL_GLSL}
  ${PLANTING_SURFACE_GLSL}
  ${TERRAIN_STITCH_GLSL}

  int elevationRing(vec2 p, vec4 rings[7]){
    for (int level = 0; level < 6; ++level) {
      vec4 bounds = rings[level];
      if (all(greaterThanEqual(p, bounds.xy)) && all(lessThanEqual(p, bounds.zw))) return level;
    }
    return 6;
  }

  float groundAtRoot(vec2 p, int level){
    vec4 bounds = uElevationRings[level];
    float spacing = float(1 << level);
    int factor = level < 6 ? 2 : uHorizonTerrain ? ${HORIZON_STITCH_FACTOR} : 1;
    vec2 f = fract(p / spacing);
    if (all(equal(f, vec2(0.0)))) return stitchedElevation(p, bounds, spacing, factor);
    vec2 cell = floor(p / spacing) * spacing;
    float a = stitchedElevation(cell + vec2(spacing, 0.0), bounds, spacing, factor);
    float b = stitchedElevation(cell + vec2(0.0, spacing), bounds, spacing, factor);
    return f.x + f.y <= 1.0 ? a*f.x + b*f.y + stitchedElevation(cell, bounds, spacing, factor)*(1.0-f.x-f.y)
      : a*(1.0-f.y) + b*(1.0-f.x) + stitchedElevation(cell + spacing, bounds, spacing, factor)*(f.x+f.y-1.0);
  }

  void main(){
    ivec2 cell = ivec2(gl_FragCoord.xy);
    outColor = vec4(0.0);
    if (cell.y * ${SCATTER_WIDTH} + cell.x >= uScatterCount) return;
    vec4 candidate = texelFetch(uScatterSites, cell, 0);
    float roll = candidate.w;
    if (roll > 0.99999) return;
    vec2 root = candidate.xy;
    int role = int(round(candidate.z));
    int biome = worldBiome(root);
    vec3 surface = plantingSurface(root);
    float up = surface.x;
    int material = terrainMaterial(root + uSeedOffset, up, surface.y, surface.z, uBiomeGrass[biome].x, biome);
    bool materialOk = role == 0 ? material != MATERIAL_SAND : (material == MATERIAL_GRASS || material == MATERIAL_DIRT);
    if (role == 3) materialOk = materialOk && up >= uBushMinUp[biome];
    if (!materialOk) return;
    float amount = role == 3 ? uBushAmount[biome]
      : uScatterAmount[biome][role] * uScatterAmount[biome].a;
    if (roll > amount) return;
    int level = elevationRing(root, uElevationRings);
    float floorY = groundAtRoot(root, level);
    if (role == 3 && floorY >= uForestProfiles[biome].z) return;
    float n = floor(clamp((floorY + 8192.0) * 1024.0, 0.0, 16777215.0));
    outColor = vec4(floor(n / 65536.0), floor(mod(n, 65536.0) / 256.0), mod(n, 256.0),
      float(biome + 1)) / 255.0;
  }
`;

/** Evaluate terrain height, biome and per-biome scatter acceptance once per
 * candidate site. The instanced mesh shaders then only fetch one texel. */
export class ScatterGroundCache {
  readonly target: THREE.WebGLRenderTarget;
  readonly scatterAmount: THREE.Vector4[];
  readonly bushAmount: Float32Array;
  readonly bushMinUp: Float32Array;
  private readonly camera = new THREE.Camera();
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private input?: THREE.DataTexture;
  private data = new Float32Array(0);

  constructor(uniforms: Record<string, THREE.IUniform>) {
    this.target = new THREE.WebGLRenderTarget(SCATTER_WIDTH, 1, {
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, stencilBuffer: false,
    });
    this.scatterAmount = BIOMES.map(() => new THREE.Vector4());
    this.bushAmount = new Float32Array(BIOMES.length);
    this.bushMinUp = new Float32Array(BIOMES.length);
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: FRAGMENT, depthTest: false, depthWrite: false,
      uniforms: { ...uniforms, uScatterSites: { value: null }, uScatterCount: { value: 0 },
        uScatterAmount: { value: this.scatterAmount },
        uBushAmount: { value: this.bushAmount }, uBushMinUp: { value: this.bushMinUp } },
    }));
    this.mesh.frustumCulled = false;
  }

  setSites(sites: Float32Array, count: number): void {
    const needed = Math.max(1, Math.ceil(count / SCATTER_WIDTH));
    if (!this.input || this.input.image.height < needed) {
      this.input?.dispose();
      const height = 2 ** Math.ceil(Math.log2(needed));
      this.data = new Float32Array(SCATTER_WIDTH * height * 4);
      this.input = new THREE.DataTexture(this.data, SCATTER_WIDTH, height, THREE.RGBAFormat, THREE.FloatType);
      this.input.minFilter = this.input.magFilter = THREE.NearestFilter;
      this.mesh.material.uniforms.uScatterSites.value = this.input;
      this.target.setSize(SCATTER_WIDTH, height);
    }
    this.data.fill(0);
    this.data.set(sites.subarray(0, count * 4));
    this.input.needsUpdate = true;
    this.mesh.material.uniforms.uScatterCount.value = count;
  }

  get sitesTexture(): THREE.Texture | null { return this.input ?? null; }

  refresh(renderer: THREE.WebGLRenderer): void {
    const previous = renderer.getRenderTarget(), autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      renderer.setRenderTarget(this.target);
      renderer.render(this.mesh, this.camera);
    } finally {
      renderer.setRenderTarget(previous);
      renderer.autoClear = autoClear;
    }
  }

  dispose(): void {
    this.input?.dispose();
    this.target.dispose();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
