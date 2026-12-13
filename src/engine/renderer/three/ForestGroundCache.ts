import * as THREE from 'three';
import { BIOMES } from '../../settings/Biomes';
import { BIOME_GLSL } from '../../world/BiomeField';
import { FOREST_FIELD_GLSL, TREE_SITE_SPACING } from '../../world/ForestField';
import { HORIZON_STITCH_FACTOR, PLANTING_SURFACE_GLSL, TERRAIN_FIELD_GLSL, TERRAIN_MATERIAL_GLSL, TERRAIN_STITCH_GLSL } from '../../world/Terrain';

const WIDTH = 256;
export const FOREST_ROOT_BLOCK = 16;
export const FOREST_GROUND_LOOKUP = /* glsl */ `
  uniform sampler2D uForestGround;
  ivec2 forestTexel(int id){ return ivec2(id % ${WIDTH}, id / ${WIDTH}); }
`;

const FRAGMENT = /* glsl */ `
  uniform sampler2D uCandidateRoots;
  uniform int uCandidateCount;
  uniform vec4 uElevationRings[7], uPreviousElevationRings[7];
  uniform bool uFullGroundRefresh, uDirtyRootFlags, uHorizonTerrain;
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

  bool interiorRoot(vec2 p, vec4 bounds, float spacing){
    return all(greaterThan(p, bounds.xy + spacing)) && all(lessThan(p, bounds.zw - spacing));
  }

  bool sameGroundTriangle(vec2 p, int level){
    if (level != elevationRing(p, uPreviousElevationRings)) return false;
    if (level == 6 && !uHorizonTerrain) return true;
    vec4 before = uPreviousElevationRings[level], after = uElevationRings[level];
    float spacing = float(1 << level);
    return all(equal(before, after)) || (interiorRoot(p, before, spacing) && interiorRoot(p, after, spacing));
  }

  float groundAtRoot(vec2 p, int level){
    // Match the rendered terrain triangle, including vertices interpolated
    // onto a coarser edge at a ring seam.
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
    if (cell.y * ${WIDTH} + cell.x >= uCandidateCount) return;
    vec4 candidate = texelFetch(uCandidateRoots, cell, 0);
    if (all(equal(candidate, vec4(0.0)))) return;
    vec2 root = candidate.xy;
    bool changedRoot = uDirtyRootFlags && candidate.w < 0.0;
    int level = elevationRing(root, uElevationRings);
    // A camera snap leaves most world-aligned terrain triangles untouched.
    // Preserve those texels instead of doing biome, terrain and grove work.
    if (!uFullGroundRefresh && !changedRoot && sameGroundTriangle(root, level)) discard;
    float chance = candidate.w == -1.0 ? 0.0 : abs(candidate.w);
    int biome = worldBiome(root);
    vec3 profile = uForestProfiles[biome];
    ivec2 site = ivec2(floor(root / ${TREE_SITE_SPACING}.0));
    if (profile.x <= 0.0 || chance > treeSiteProbability(profile.x) ||
        groveHash(site, uint(uBiomeSeed) + 4001u) > groveEdge(groveThreshold(profile.x), candidate.z)) return;
    // Same broad footprint as the visible ground material. The draw shader
    // only ever sees accepted roots.
    vec3 surface = plantingSurface(root);
    float up = surface.x;
    float mixWeights[TREE_SLOTS];
    float totalWeight = treeWeights(biome, surface.y, mixWeights);
    if (totalWeight <= 0.0) return;
    // Thinning trees out on steep ground used to be a hard cutoff. Because
    // the mountain surface has shallow shelves between slopes, that cutoff
    // left rows of bare contour bands. Fade the planting probability instead:
    // slopes near the limit keep most of their trees, steeper ground thins
    // gradually, and the stable per-root roll keeps the transition ragged.
    float slopeChance = treeSlopeChance(profile.y, up);
    if (groveHash(ivec2(floor(root)), uint(biome + 9101)) > slopeChance) return;
    // Reject unplantable material before evaluating the triangle's three
    // expensive mountain samples.
    int material = terrainMaterial(root + uSeedOffset, up, surface.y, surface.z, uBiomeGrass[biome].x, biome);
    if (material != MATERIAL_GRASS && material != MATERIAL_DIRT) return;
    float floorY = groundAtRoot(root, level);
    if (floorY >= profile.z) return;
    float n = floor(clamp((floorY + 8192.0) * 1024.0, 0.0, 16777215.0));
    int species = treeSpecies(mixWeights, totalWeight * groveHash(site, uint(uBiomeSeed) + 6101u));
    outColor = vec4(floor(n / 65536.0), floor(mod(n, 65536.0) / 256.0), mod(n, 256.0), float(1 + biome * TREE_SLOTS + species)) / 255.0;
  }
`;

/** Evaluate planting once per root, not on every trunk or billboard vertex.
 * RGBA8 stores a millimeter-scale height and packed biome/species ID; alpha zero rejects it. */
export class ForestGroundCache {
  readonly target = new THREE.WebGLRenderTarget(WIDTH, 1, {
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, stencilBuffer: false,
  });
  private readonly camera = new THREE.Camera();
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private input?: THREE.DataTexture;
  private rootData = new Float32Array(0);

  private readonly rings: THREE.Vector4[];
  private readonly previousRings: THREE.Vector4[];
  private readonly updatedBlocks = new Set<number>();
  private resetTarget = true;
  fullRefreshes = 0;
  incrementalRefreshes = 0;

  get hasChangedRoots(): boolean { return this.resetTarget || this.updatedBlocks.size > 0; }

  constructor(uniforms: Record<string, THREE.IUniform>) {
    this.rings = uniforms.uElevationRings.value;
    this.previousRings = this.rings.map((ring) => ring.clone());
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: FRAGMENT, depthTest: false, depthWrite: false,
      uniforms: { ...uniforms, uCandidateRoots: { value: null }, uCandidateCount: { value: 0 },
        uPreviousElevationRings: { value: this.previousRings }, uFullGroundRefresh: { value: true }, uDirtyRootFlags: { value: false } },
    }));
    this.mesh.frustumCulled = false;
  }

  /** Stable block IDs let us refresh new or recycled tiles without replanting
   * the rest of the forest. The sign of the chance channel marks a dirty root. */
  setRoots(roots: Float32Array, count: number, blocks: readonly number[]): void {
    for (const block of blocks) this.updatedBlocks.add(block);
    const needed = Math.max(1, Math.ceil(count / WIDTH));
    if (!this.input || this.input.image.height < needed) {
      this.input?.dispose();
      const height = 2 ** Math.ceil(Math.log2(needed));
      this.rootData = new Float32Array(WIDTH * height * 4);
      this.input = new THREE.DataTexture(this.rootData, WIDTH, height, THREE.RGBAFormat, THREE.FloatType);
      this.mesh.material.uniforms.uCandidateRoots.value = this.input;
      this.target.setSize(WIDTH, height);
      this.resetTarget = true;
    }
    if (this.hasChangedRoots) {
      this.rootData.set(roots.subarray(0, count * 4));
      for (const block of this.updatedBlocks) {
        const begin = block * FOREST_ROOT_BLOCK * 4;
        for (let i = begin; i < Math.min(begin + FOREST_ROOT_BLOCK * 4, count * 4); i += 4) {
          if (this.rootData[i] || this.rootData[i+1] || this.rootData[i+2] || this.rootData[i+3]) {
            this.rootData[i+3] = this.rootData[i+3] === 0 ? -1 : -this.rootData[i+3];
          }
        }
      }
      this.input.needsUpdate = true;
    }
    this.mesh.material.uniforms.uCandidateCount.value = count;
  }

  refresh(renderer: THREE.WebGLRenderer, full = false): void {
    const u = this.mesh.material.uniforms;
    u.uFullGroundRefresh.value = full || this.resetTarget;
    u.uDirtyRootFlags.value = this.updatedBlocks.size > 0;
    const previous = renderer.getRenderTarget(), autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      renderer.setRenderTarget(this.target);
      renderer.render(this.mesh, this.camera);
      if (u.uFullGroundRefresh.value) this.fullRefreshes++;
      else this.incrementalRefreshes++;
      this.previousRings.forEach((ring, i) => ring.copy(this.rings[i]));
      this.updatedBlocks.clear();
      this.resetTarget = false;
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
