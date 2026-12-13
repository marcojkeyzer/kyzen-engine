import { Color, Vector4 } from 'three';
import type { Settings } from '../settings/Settings';

// Grade breaks in island-local coordinates. The tidal mouth and lake are
// level; one planar reach climbs from the mouth to the lake.
export const TIDE_END = -0.63;
export const LAKE_START = -0.24;
export const LAKE_END = 0.59;
export const LAND_FILL = 3; // 300% closes the last ocean basins
export const waterElevationKeys = ['uWaterLayout', 'uWaterShape', 'uWaterTypes'] as const;

const random = (x: number, z: number, seed: number): number => {
  let h = (Math.imul(x, 0x9e3779b1) + Math.imul(z, 0x85ebca77)) ^ Math.imul(seed, 0x27d4eb2d);
  h = Math.imul(h ^ h >>> 16, 0x7feb352d);
  h = Math.imul(h ^ h >>> 15, 0x846ca68b);
  return ((h ^ h >>> 16) >>> 8) / 16777216;
};

/** Same catchment placement as the GLSL. Rivers stay in their home cell as land expands. */
export function islandProfile(x: number, z: number, size: number, seed: number, coverage: number) {
  const variant = random(x, z, seed + 319), phase = random(x, z, seed + 691);
  return {
    x: (x + 0.5 + 0.14 * (random(x, z, seed + 17) - 0.5)) * size,
    z: (z + 0.5 + 0.14 * (random(x, z, seed + 197) - 0.5)) * size,
    radius: size * Math.min(1, coverage) * (0.21 + 0.12 * variant) * (variant < 0.24 ? 0.75 : 1),
    angle: 2 * Math.PI * phase,
    variant, phase,
  };
}

export function waterUniforms() {
  return {
    uWaterLayout: { value: new Vector4(0, 0, 7200, 0) }, // enabled, sea level, island spacing, seed
    uWaterShape: { value: new Vector4(65, 360, 0.004, 0.94) }, // river half-width, lake radius, grade, land scale
    uWaterTypes: { value: new Vector4(1, 1, 1, 0) },
    uSandWidths: { value: new Vector4(30, 12, 0, 0) },
    uBeachSand: { value: new Color() }, uRiverSand: { value: new Color() },
  };
}

export function updateWaterUniforms(settings: Settings, u: ReturnType<typeof waterUniforms>): void {
  const types = u.uWaterTypes.value.set(settings.get('waterOcean'), settings.get('waterRivers'), settings.get('waterLakes'), 0);
  u.uWaterLayout.value.set(settings.get('waterEnabled') * Math.max(types.x, types.y, types.z),
    settings.get('waterLevel'), settings.get('waterIslandSpacing') * 1000, settings.get('terrainSeed'));
  u.uWaterShape.value.set(settings.get('waterRiverWidth') / 2, settings.get('waterLakeRadius'),
    settings.get('waterGrade') / 100, settings.get('waterLandScale') / 100);
  u.uSandWidths.value.set(settings.get('waterBeachWidth'), settings.get('waterBankWidth'), 0, 0);
  u.uBeachSand.value.setHex(settings.get('waterBeachSand'));
  u.uRiverSand.value.setHex(settings.get('waterRiverSand'));
}

export const WATER_FIELD_GLSL = /* glsl */ `
  uniform vec4 uWaterLayout, uWaterShape, uWaterTypes, uSandWidths;
  uniform vec3 uBeachSand, uRiverSand;

  float islandRandom(uvec2 key, uint seed){
    uint h = ((key.x * 0x9e3779b1u) + (key.y * 0x85ebca77u)) ^ (seed * 0x27d4eb2du);
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return float((h ^ (h >> 16u)) >> 8u) / 16777216.0;
  }

  float inlandLevel(float along, float radius, bool hasLake){
    float grade = hasLake ? clamp(along - ${TIDE_END}, 0.0, ${LAKE_START - TIDE_END}) + max(0.0, along - ${LAKE_END})
      : max(0.0, along - ${TIDE_END});
    return uWaterLayout.y + uWaterShape.z * radius * grade;
  }

  float islandRadius(float size, float scale, float variant){
    return size * scale * (0.21 + 0.12 * variant) * (variant < 0.24 ? 0.75 : 1.0);
  }

  vec2 islandOffset(uvec2 key, uint seed){
    return 0.14 * (vec2(islandRandom(key, seed + 17u), islandRandom(key, seed + 197u)) - 0.5);
  }

  float islandCoast(vec2 q, float phase, float a, float radius){
    vec2 ellipse = q / vec2(0.71 + 0.29 * phase, 1.0);
    float angle = atan(ellipse.y, ellipse.x + 1e-8);
    float r = length(ellipse);
    float outline = 1.0 + smoothstep(0.19, 0.64, r) * (0.105*sin(3.0*angle + a) + 0.065*sin(5.0*angle - a) + 0.038*sin(9.0*angle + 0.8*a));
    return (outline - r) * radius;
  }

  vec2 islandLocal(vec2 relative, float angle){
    vec2 dir = vec2(cos(angle), sin(angle));
    return vec2(dot(relative, dir), dot(relative, vec2(-dir.y, dir.x)));
  }

  float expandedCoast(vec2 p){
    float fullness = uWaterShape.w;
    // At maximum, there is no ocean or beach, but rivers and lakes remain.
    if (fullness >= ${LAND_FILL}.0) return 675.0;
    float size = uWaterLayout.z;
    vec2 cell = floor(p / size), local = p / size - cell - 0.5;
    uint seed = uint(uWaterLayout.w);
    // The union closes scattered channels first. A broad rise underneath
    // fills the last open basins smoothly, including deliberately empty cells.
    float infill = smoothstep(2.45, ${LAND_FILL}.0, fullness);
    float coast = mix(-1000.0, 675.0, infill * infill);
    for (int j = -1; j <= 1; ++j) for (int i = -1; i <= 1; ++i) {
      vec2 delta = vec2(float(i), float(j));
      vec2 relative = local - delta;
      if ((1.208 * 0.33 * fullness + 0.10 - length(relative)) * size < coast) continue;
      uvec2 key = uvec2(ivec2(cell + delta));
      float variant = islandRandom(key, seed + 319u);
      if (variant < 0.105) continue;
      float radius = islandRadius(size, fullness, variant);
      relative = (relative - islandOffset(key, seed)) * size;
      if (1.208 * radius - length(relative) < coast) continue;
      float phase = islandRandom(key, seed + 691u);
      float a = phase * 6.28318530718;
      coast = max(coast, islandCoast(islandLocal(relative/radius, a), phase, a, radius));
    }
    // Far inside expanded land, the exact distance is irrelevant to sand
    // and relief. Saturate before switching to the all-land fast path.
    return min(coast, 675.0);
  }

  // x: coast (positive on land), y: inland bank (positive when dry),
  // z: lake share, w: inland surface elevation. Use a single catchment for
  // hydrology, even when the coastline is a union crossing cell boundaries.
  vec4 localWaterField(vec2 p){
    float size = uWaterLayout.z;
    vec2 cell = floor(p / size);
    uvec2 key = uvec2(ivec2(cell));
    uint seed = uint(uWaterLayout.w);
    float variant = islandRandom(key, seed + 319u);
    if (variant < 0.105) return vec4(-1600.0, 1e6, 0.0, uWaterLayout.y);
    float radius = islandRadius(size, min(1.0, uWaterShape.w), variant);
    vec2 center = (cell + 0.5 + islandOffset(key, seed)) * size;
    vec2 relative = (p - center) / radius;
    // The common open-sea path skips rotation and channel work.
    if (dot(relative, relative) > 1.77) return vec4(-max(160.0, (length(relative) - 1.16) * radius), 1e6, 0.0, uWaterLayout.y);
    float phase = islandRandom(key, seed + 691u);
    float a = phase * 6.28318530718;
    vec2 q = islandLocal(relative, a);
    float coast = uWaterShape.w > 1.0 ? 1e6 : islandCoast(q, phase, a, radius);
    if (uWaterTypes.y + uWaterTypes.z == 0.0 || (uWaterShape.w <= 1.0 && coast < -240.0) || q.y < -1.24 || q.y > 0.98) {
      return vec4(coast, 1e6, 0.0, uWaterLayout.y);
    }
    float along = q.y;
    float meander = (0.097 + 0.089*variant)*sin(6.7*along + a) + 0.046*sin(16.0*along - a);
    float crossStream = (q.x - meander) * radius;
    float width = min(uWaterShape.x, radius * 0.14) * (0.59 + 0.46*variant);
    float estuary = uWaterTypes.x * (1.0-smoothstep(-0.94, -0.64, along));
    float river = 1e6;
    if (uWaterTypes.y > 0.0 && variant > 0.14) {
      float head = mix(0.40, 0.78, phase);
      float halfWidth = width * (0.82 + 0.19*sin(12.0*along + a) + 1.28*estuary);
      float endCap = uWaterShape.w > 1.0 ? max(0.0, -1.06 - along) * radius : 0.0;
      river = max(length(vec2(crossStream, endCap)) - halfWidth, (along - head)*radius);
      if (uWaterTypes.x == 0.0) river = max(river, (-0.87 - along) * radius);
      if (variant > 0.44) {
        float fork = along + 0.29;
        float side = phase > 0.5 ? 1.0 : -1.0;
        float tributary = crossStream - side * radius * (0.56*fork + 0.055*sin(11.0*fork));
        river = min(river, max(abs(tributary) - 0.52*width, max(-fork, along - 0.52)*radius));
        if (variant > 0.77) {
          float branch = crossStream + side * radius * (0.39*fork - 0.052*sin(13.0*fork));
          river = min(river, max(abs(branch) - 0.39*width, max(-fork, along - 0.39)*radius));
        }
      }
    }
    float lake = 1e6;
    bool hasLake = uWaterTypes.z > 0.0 && variant > 0.29;
    if (hasLake && abs(along - 0.17) < 0.72) {
      float lakeWidth = min(uWaterShape.y, radius * 0.33) * (0.71 + 0.29*phase);
      float lengthwise = (along - (0.12 + 0.11*phase)) / (0.17 + 0.15*variant);
      float bay = 0.10*sin(31.0*along + a) + 0.12*sin(12.0*along - a);
      lake = (length(vec2(crossStream / (lakeWidth * (1.0+bay)), lengthwise)) - 1.0) * lakeWidth;
    }
    return vec4(coast, min(river, lake), 1.0-smoothstep(-25.0, 25.0, lake-river), inlandLevel(along, radius, hasLake));
  }

  vec4 waterField(vec2 p){
    bool expanded = uWaterShape.w > 1.0;
    vec4 field = expanded && uWaterTypes.y + uWaterTypes.z == 0.0 ? vec4(1e6, 1e6, 0.0, uWaterLayout.y) : localWaterField(p);
    if (expanded && uWaterTypes.x > 0.0) field.x = expandedCoast(p);
    return field;
  }

  float sandLimit(float beach){ return mix(uSandWidths.y, uSandWidths.x, beach); }
  vec3 shoreSurface(vec4 field){
    float sea = uWaterTypes.x > 0.0 ? field.x : 1e6;
    float d = min(sea, field.y);
    float beach = 1.0-smoothstep(-12.0, 12.0, sea - field.y);
    return vec3(d, beach, field.z);
  }

  float waterBed(float d, float beach){
    float nearBed = d * mix(0.19, 0.10, beach);
    return d < 0.0 ? max(nearBed, mix(-24.0, -100.0, beach)) : min(nearBed, 40.0);
  }

  float carveWater(vec4 field, float original){
    float land = original;
    if (uWaterTypes.x > 0.0) {
      float sea = uWaterLayout.y;
      float coast = field.x;
      float shelf = sea + waterBed(coast, 1.0);
      if (coast <= 0.0) {
        return field.y < 0.0 ? mix(shelf, min(shelf, sea + waterBed(field.y, 0.0)), smoothstep(-160.0, 0.0, coast)) : shelf;
      }
      float interior = smoothstep(28.0, 440.0, coast);
      land = mix(shelf, max(original, sea + 15.0) + min(36.0, 0.027 * coast), interior);
    }
    if (field.y >= 235.0) return land;
    float shelf = field.w + waterBed(field.y, 0.0);
    float bank = smoothstep(10.0, 235.0, field.y);
    return mix(shelf, land, bank);
  }

  bool sandyBank(vec3 field, float breakup){
    return field.x <= sandLimit(field.y) * mix(0.78, 1.19, breakup);
  }

  vec3 wetSandColor(float beach, float wet, float grain){
    return mix(uRiverSand, uBeachSand, beach) * mix(1.0, 0.55, wet) * mix(0.78, 1.19, grain);
  }
`;
