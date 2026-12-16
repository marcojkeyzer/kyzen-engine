#pragma once
// The old camera-centred clipmap LOD rings are gone. Keep this header as the
// stable include point for native sources; the fixed quadtree lives in
// terrain-chunks.hpp and its GLSL mirror in shaders/terrain-chunks.glsl.
#include "terrain-chunks.hpp"

namespace clipmap = chunks;
