// Compatibility include. The old ring-edge geomorph is gone; terrain LOD is now
// a fixed origin-aligned quadtree of static chunks, selected by the exact
// CPU/GLSL split test in terrain-chunks.glsl. Include view.glsl before this.
#include "terrain-chunks.glsl"
