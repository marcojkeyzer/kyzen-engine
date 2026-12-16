// Shared with VegetationLayout in main.cpp: an indirect header followed by
// compact grass, mesh-tree and impostor root arrays. 48 bytes per root.
#include "model-variants.glsl"
struct Tuft { vec4 root; vec4 tint; vec4 haze; };
const uint GRASS_NEAR = 4096u, GRASS_CAPACITY = 12288u;
const uint FOREST_SIDE = 192u, TREE_NEAR_CAPACITY = 4096u;
const uint FOREST_CELLS = FOREST_SIDE * FOREST_SIDE;
const uint TREE_NEAR_BASE = GRASS_CAPACITY, TREE_CARD_BASE = TREE_NEAR_BASE + TREE_NEAR_CAPACITY;
const uint GROVE_CARD_BASE = TREE_CARD_BASE + FOREST_CELLS;
// Both grove tiers append to one packed instance list. The host dispatches
// fixed guard blocks of 174² + 122² = 45,160 invocations (the maximum projected
// grid sides), and the placement shaders reject cells outside the live sides.
// 49,152 roots leaves headroom of 3,992 above that exact write bound.
const uint GROVE_CARD_CAPACITY = 49152u;
const uint MODEL_BASE = GROVE_CARD_BASE + GROVE_CARD_CAPACITY;
const uint GROVE_OUTER_BIT = 1u << 22u;
const uint GROVE_GRADE_MASK = 0xFFFFFu;
layout(set=0,binding=0,std430) buffer VegetationRoots {
    uvec4 drawInfo[5]; // grass, indexed trees (two slots), tree and grove cards
    uint modelCmd[5u * MODEL_VARIANTS];
    uint modelPad[MODEL_HDR_PAD];
    Tuft field[];
} vegetation;
