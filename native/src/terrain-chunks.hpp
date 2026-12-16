#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <vector>

// Fixed, origin-aligned quadtree chunks. Every chunk is the same 16x16-cell
// local grid; only its world origin and spacing change. The camera picks leaves
// with a split test that depends on the node box and the eye, never on a
// per-vertex morph. Neighbouring leaves may use different spacings. There are
// no vertical skirt strips: a fine boundary vertex is evaluated on the straight
// edge of the coarsest selected leaf touching that world point, so the fine and
// coarse sides share the exact same line. Interior vertices never move, and a
// corner only takes the coarsest of at most two neighbouring edges.
//
// The GLSL mirror lives in shaders/terrain-chunks.glsl. Keep the split test,
// root span, box distance, and power-of-two sizing identical.
namespace chunks {
inline constexpr int cells = 16;
inline constexpr int side = cells + 1;
// Shared top grid only. The old four boundary strips and their 384 indices are
// gone; stitching is a vertex-height rule, not extra geometry.
inline constexpr int vertexCount = side * side;
inline constexpr uint32_t indexCount = 6 * cells * cells;
inline constexpr uint32_t chunkTriangles = indexCount / 3;
inline constexpr int rootSpan = 2;
// Leaves selected by the split test stay around a dozen per level on every
// quality tier. These guards are intentionally much wider than the measured
// maximum so a future tuning change cannot overrun an instance buffer.
inline constexpr uint32_t maxChunks = 1024;
inline constexpr uint32_t maxInstances = 2 * maxChunks;
struct Instance { float x, z, step, size; };
inline constexpr uint32_t instanceBufferBytes = maxInstances * sizeof(Instance);
static_assert(vertexCount <= 65536, "uint16 chunk indices must address every local vertex");
static_assert(sizeof(Instance) == 16);
static_assert(instanceBufferBytes <= 65536, "chunk update must fit the Vulkan update-buffer bound");

constexpr int tier(int quality) { return quality < 25 ? 0 : quality < 75 ? 1 : 2; }
constexpr int levels(int detail) { return 11 + detail; }
constexpr float spacing(int detail) { return 2.0f / float(1 << detail); }
constexpr int rootLevel(int detail) { return levels(detail) - 1; }
// cells == 2^4, so a level's chunk size is base * 2^(level+4), exactly.
inline float chunkSize(int detail, int level) {
    return std::ldexp(spacing(detail), level + 4);
}
inline float chunkStep(int detail, int level) {
    return std::ldexp(spacing(detail), level);
}
inline float rootSize(int detail) {
    return chunkSize(detail, rootLevel(detail));
}
inline float maxStep(int detail) {
    return chunkStep(detail, rootLevel(detail));
}
inline float boxDistance(float px, float pz, float ox, float oz, float size) {
    const float dx = std::max(std::max(ox - px, px - (ox + size)), 0.0f);
    const float dz = std::max(std::max(oz - pz, pz - (oz + size)), 0.0f);
    return std::max(dx, dz);
}
inline bool split(int detail, int level, float distance) {
    return level > 0 && distance <= 0.5f * chunkSize(detail, level);
}
struct Leaf {
    int level{};
    float x{}, z{}, size{};
};
inline float maxDistance(const Leaf& leaf, float px, float pz) {
    const float dx = std::max(std::abs(px - leaf.x), std::abs(px - (leaf.x + leaf.size)));
    const float dz = std::max(std::abs(pz - leaf.z), std::abs(pz - (leaf.z + leaf.size)));
    return std::hypot(dx, dz);
}
// Selected leaves are flat, non-overlapping children of root nodes in a
// 5x5 root neighbourhood. The root containing the eye therefore always splits
// to level 0, while roots far enough away stay coarse.
inline void selectLeaves(float eyeX, float eyeZ, int detail, std::vector<Leaf>& leaves) {
    leaves.clear();
    const float root = rootSize(detail);
    const float rootX = std::floor(eyeX / root);
    const float rootZ = std::floor(eyeZ / root);
    struct Node { int level; float x, z; };
    std::array<Node, 4096> stack{};
    size_t count{};
    const int top = rootLevel(detail);
    for (int iz = -rootSpan; iz <= rootSpan; ++iz)
        for (int ix = -rootSpan; ix <= rootSpan; ++ix)
            stack[count++] = {top, (rootX + float(ix)) * root, (rootZ + float(iz)) * root};
    while (count) {
        const Node node = stack[--count];
        const float size = chunkSize(detail, node.level);
        if (split(detail, node.level, boxDistance(eyeX, eyeZ, node.x, node.z, size))) {
            const float half = size * 0.5f;
            const int child = node.level - 1;
            stack[count++] = {child, node.x, node.z};
            stack[count++] = {child, node.x + half, node.z};
            stack[count++] = {child, node.x, node.z + half};
            stack[count++] = {child, node.x + half, node.z + half};
        } else {
            leaves.push_back({node.level, node.x, node.z, size});
        }
    }
    std::sort(leaves.begin(), leaves.end(), [](const Leaf& a, const Leaf& b) {
        if (a.level != b.level) return a.level < b.level;
        if (a.z != b.z) return a.z < b.z;
        return a.x < b.x;
    });
}
inline Instance instance(const Leaf& leaf, int detail) {
    return {leaf.x, leaf.z, chunkStep(detail, leaf.level), leaf.size};
}
// One local index grid is shared by every chunk instance. Top triangles match
// the probe's fixed diagonal. Stitched boundary vertices use the same indices;
// no skirt or other extra topology is submitted.
inline std::vector<uint16_t> indices() {
    std::vector<uint16_t> data;
    data.reserve(indexCount);
    for (int z = 0; z < cells; ++z) {
        for (int x = 0; x < cells; ++x) {
            const auto a = static_cast<uint16_t>(z * side + x);
            data.insert(data.end(), {a, uint16_t(a + side), uint16_t(a + 1),
                uint16_t(a + 1), uint16_t(a + side), uint16_t(a + side + 1)});
        }
    }
    return data;
}
}
