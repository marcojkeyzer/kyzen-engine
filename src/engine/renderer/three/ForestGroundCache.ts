import * as THREE from 'three';
import { BIOMES } from '../../settings/Biomes';
import { BIOME_GLSL } from '../../world/BiomeField';
import { FOREST_FIELD_GLSL, TREE_SITE_SPACING } from '../../world/ForestField';
import { PLANTING_SURFACE_GLSL, TERRAIN_FIELD_GLSL, TERRAIN_MATERIAL_GLSL } from '../../world/Terrain';

const WIDTH = 256;
export const FOREST_GROUND_LOOKUP = /* glsl */ `
  uniform sampler2D uForestGround;
  ivec2 forestTexel(int id){ return ivec2(id % ${WIDTH}, id / ${WIDTH}); }
`;

const FRAGMENT = /* glsl */ `
  uniform sampler2D uCandidateRoots;
  uniform int uCandidateCount;
  uniform vec4 uElevationRings[7];
  uniform vec3 uBiomeGrass[${BIOMES.length}];
  out vec4 outColor;
  ${BIOME_GLSL}
  ${FOREST_FIELD_GLSL}
  ${TERRAIN_FIELD_GLSL}
  ${TERRAIN_MATERIAL_GLSL}

  ${PLANTING_SURFACE_GLSL}

  float ringVertex(vec2 p, vec4 bounds, float spacing, bool stitch){
    if (stitch) {
      ivec2 grid = ivec2(round((p - bounds.xy) / spacing));
      bool xEdge = p.x == bounds.x || p.x == bounds.z;
      bool zEdge = p.y == bounds.y || p.y == bounds.w;
      vec2 offset = vec2(zEdge && (grid.x & 1) != 0 ? spacing : 0.0,
        xEdge && (grid.y & 1) != 0 ? spacing : 0.0);
      if (any(notEqual(offset, vec2(0.0)))) return 0.5 * (elevation(p - offset) + elevation(p + offset));
    }
    return elevation(p);
  }

  float groundAtRoot(vec2 p){
    // Match the rendered terrain triangle, including vertices interpolated
    // onto a coarser edge at a ring seam.
    int level = 0;
    for (; level < 6; ++level) {
      vec4 bounds = uElevationRings[level];
      if (all(greaterThanEqual(p, bounds.xy)) && all(lessThanEqual(p, bounds.zw))) break;
    }
    vec4 bounds = uElevationRings[level];
    float spacing = float(1 << level);
    bool stitch = level < 6;
    vec2 f = fract(p / spacing);
    if (all(equal(f, vec2(0.0)))) return ringVertex(p, bounds, spacing, stitch);
    vec2 cell = floor(p / spacing) * spacing;
    float a = ringVertex(cell + vec2(spacing, 0.0), bounds, spacing, stitch);
    float b = ringVertex(cell + vec2(0.0, spacing), bounds, spacing, stitch);
    return f.x + f.y <= 1.0 ? a*f.x + b*f.y + ringVertex(cell, bounds, spacing, stitch)*(1.0-f.x-f.y)
      : a*(1.0-f.y) + b*(1.0-f.x) + ringVertex(cell + spacing, bounds, spacing, stitch)*(f.x+f.y-1.0);
  }

  void main(){
    ivec2 cell = ivec2(gl_FragCoord.xy);
    outColor = vec4(0.0);
    if (cell.y * ${WIDTH} + cell.x >= uCandidateCount) return;
    vec4 candidate = texelFetch(uCandidateRoots, cell, 0);
    vec2 root = candidate.xy;
    int biome = worldBiome(root);
    vec3 profile = uForestProfiles[biome];
    ivec2 site = ivec2(floor(root / ${TREE_SITE_SPACING}.0));
    if (profile.x <= 0.0 || candidate.w > treeSiteProbability(profile.x) ||
        groveHash(site, uint(uBiomeSeed) + 4001u) > groveEdge(groveThreshold(profile.x), candidate.z)) return;
    // Same broad footprint as the visible ground material. The draw shader
    // only ever sees accepted roots.
    vec3 surface = plantingSurface(root);
    float up = surface.x;
    // Thinning trees out on steep ground used to be a hard cutoff. Because
    // the mountain surface has shallow shelves between slopes, that cutoff
    // left rows of bare contour bands. Fade the planting probability instead:
    // slopes near the limit keep most of their trees, steeper ground thins
    // gradually, and the stable per-root roll keeps the transition ragged.
    float slopeChance = treeSlopeChance(profile.y, up);
    if (groveHash(ivec2(floor(root)), uint(biome + 9101)) > slopeChance) return;
    float floorY = groundAtRoot(root);
    if (floorY >= profile.z) return;
    // Match the rendered terrain material: only grass and dirt are plantable.
    int material = terrainMaterial(root + uSeedOffset, up, surface.y, surface.z, uBiomeGrass[biome].x, biome);
    if (material == MATERIAL_ROCK || material == MATERIAL_SNOW) return;
    float n = floor(clamp((floorY + 8192.0) * 1024.0, 0.0, 16777215.0));
    outColor = vec4(floor(n / 65536.0), floor(mod(n, 65536.0) / 256.0), mod(n, 256.0), float(biome + 1)) / 255.0;
  }
`;

/** Evaluate planting once per root, not on every trunk or billboard vertex.
 * RGBA8 stores a millimeter-scale height and biome ID; alpha zero rejects it. */
export class ForestGroundCache {
  readonly target = new THREE.WebGLRenderTarget(WIDTH, 1, {
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, stencilBuffer: false,
  });
  private readonly camera = new THREE.Camera();
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private input?: THREE.DataTexture;
  private rootData = new Float32Array(0);

  constructor(uniforms: Record<string, THREE.IUniform>) {
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: FRAGMENT, depthTest: false, depthWrite: false,
      uniforms: { ...uniforms, uCandidateRoots: { value: null }, uCandidateCount: { value: 0 } },
    }));
    this.mesh.frustumCulled = false;
  }

  /** Upload world-anchored roots. Existing blocks keep their texel indices;
   * only newly generated edge tiles contribute new values. */
  setRoots(roots: Float32Array, count: number): void {
    const needed = Math.max(1, Math.ceil(count / WIDTH));
    if (!this.input || this.input.image.height < needed) {
      this.input?.dispose();
      const height = 2 ** Math.ceil(Math.log2(needed));
      this.rootData = new Float32Array(WIDTH * height * 4);
      this.input = new THREE.DataTexture(this.rootData, WIDTH, height, THREE.RGBAFormat, THREE.FloatType);
      this.mesh.material.uniforms.uCandidateRoots.value = this.input;
      this.target.setSize(WIDTH, height);
    }
    this.rootData.set(roots.subarray(0, count * 4));
    this.input.needsUpdate = true;
    this.mesh.material.uniforms.uCandidateCount.value = count;
  }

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
