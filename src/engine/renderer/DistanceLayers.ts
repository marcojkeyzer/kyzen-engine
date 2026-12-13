export function limitReliefRange(range: number, layerEnd?: number): number {
  if (layerEnd === undefined) return range;
  return range > 0 ? Math.min(range, layerEnd) : layerEnd;
}

/** Main camera only. The shadow and planting passes still see world terrain. */
export const DISTANCE_LAYER_GLSL = /* glsl */ `
  uniform int uDistanceLayer; // 0 = unsplit, 1 = full resolution, 2 = reduced resolution
  uniform vec2 uDistanceSplit; // terrain overlap start/end, in view metres

  bool skipTerrainLayer(float depth){
    return (uDistanceLayer == 1 && depth > uDistanceSplit.y) ||
           (uDistanceLayer == 2 && depth < uDistanceSplit.x);
  }

  float nearLayerCoverage(float depth){
    return uDistanceLayer == 1 ? 1.0 - smoothstep(uDistanceSplit.x, uDistanceSplit.y, depth) : 1.0;
  }
`;