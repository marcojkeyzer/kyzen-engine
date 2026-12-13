export function limitReliefRange(range: number, layerEnd?: number): number {
  if (layerEnd === undefined) return range;
  return range > 0 ? Math.min(range, layerEnd) : layerEnd;
}

/** Main camera only. The shadow and planting passes still see world terrain. */
export const DISTANCE_LAYER_GLSL = /* glsl */ `
  uniform int uDistanceLayer; // 0 = unsplit, 1 = near, 2 = middle, 3 = horizon
  uniform vec3 uDistanceSplit; // start, midpoint, end, in view metres

  bool skipTerrainLayer(float depth){
    if (uDistanceLayer == 1) return depth > uDistanceSplit.y;
    if (uDistanceLayer == 2) return depth < uDistanceSplit.x || depth > uDistanceSplit.z;
    if (uDistanceLayer == 3) return depth < uDistanceSplit.y;
    return false;
  }

  float nearLayerCoverage(float depth){
    if (uDistanceLayer == 1) return 1.0 - smoothstep(uDistanceSplit.x, uDistanceSplit.y, depth);
    if (uDistanceLayer == 2) return 1.0 - smoothstep(uDistanceSplit.y, uDistanceSplit.z, depth);
    return 1.0;
  }
`;