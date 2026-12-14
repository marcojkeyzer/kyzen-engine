import { BIOMES } from '../../settings/Biomes';

/** Ground litter is a world-anchored heightfield sampled by the SSDM grid.
 * Rocks and sticks extrude from the captured ground; there are no litter
 * meshes or draw calls. Mushrooms are a separate SSDM foliage species. */
export const LITTER_RELIEF_GLSL = /* glsl */ `
  uniform sampler2D uLitterTexture;
  uniform vec4 uLitterAmount[${BIOMES.length}]; // overall, rocks, sticks, unused
  uniform vec3 uLitterRockColor[${BIOMES.length}];
  uniform vec3 uLitterStickColor[${BIOMES.length}];
  uniform float uLitterScale[${BIOMES.length}];

  const float LITTER_CELL = 2.72;
  struct LitterSample { vec3 color; float height; float mask; float type; float tint; };

  LitterSample litterAt(vec2 worldXZ, vec4 material, int biome, float cellWidth, float up){
    LitterSample result = LitterSample(vec3(1.0), 0.0, 0.0, 0.0, 0.0);
    if ((material.x < 0.5 && material.w < 0.5) || up < 0.42) return result;
    vec4 amount = uLitterAmount[biome];
    if (amount.x <= 0.0) return result;
    vec2 local = worldXZ / LITTER_CELL;
    vec2 cell = floor(local);
    float chance = detailHash(cell + vec2(11.3, 47.1));
    float rocks = amount.y * amount.x, sticks = amount.z * amount.x;
    int type = -1;
    if (chance < rocks) type = 0;
    else if (chance < rocks + sticks) type = 1;
    if (type < 0) return result;
    float detail = 1.0 - smoothstep(0.38, 1.05, cellWidth * 2.0);
    if (detail <= 0.0) return result;
    vec2 jitter = vec2(detailHash(cell + vec2(3.1, 7.7)), detailHash(cell + vec2(19.3, 5.9))) * 0.12 - 0.06;
    vec2 uv = fract(local + jitter);
    vec2 offset = type == 0 ? vec2(0.0, 0.0) : vec2(0.5, 0.0);
    float lod = clamp(log2(max(1.0, cellWidth * 170.0)), 0.0, 4.0);
    vec4 tex = textureLod(uLitterTexture, offset + uv * 0.5, lod);
    float typeHeight = type == 0 ? 0.48 : 0.16;
    result.height = tex.r * typeHeight * uLitterScale[biome];
    result.mask = tex.a * detail;
    result.type = float(type);
    result.tint = tex.g;
    result.color = type == 0 ? uLitterRockColor[biome] : uLitterStickColor[biome];
    return result;
  }
`;
