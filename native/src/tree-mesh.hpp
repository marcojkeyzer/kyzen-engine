#pragma once
#include <array>
#include <cstddef>
#include <cstdint>

namespace treeMesh {
// Matches the packed vertex IDs in tree.vert: three 4x8 crown lobes, then
// trunk and two branches (2x8 each), 24 branch sprays, and eight independent
// foreground leaf quads per spray frame. Shell and ring vertices are shared
// across quads; the spray and leaf quads are separate four-vertex cards. The
// foreground bark tier is appended last: one low-poly tube under each spray
// frame. Eight leaves per frame give the close tier enough individual blades
// to replace a spray card while the branch still has a single visible stem.
inline constexpr uint32_t sides = 8, crownBands = 3, crownPieces = 3, stemPieces = 3;
inline constexpr uint32_t leavesPerBranch = 8, sprays = 24;
inline constexpr uint32_t leaves = sprays*leavesPerBranch;
inline constexpr uint32_t shellVertices = (crownPieces*(crownBands+1) + stemPieces*2)*sides;
inline constexpr uint32_t sprayBase = shellVertices;
inline constexpr uint32_t leafBase = sprayBase + sprays*4;
// Each bark branch is a root triangle, a mid-span triangle and a two-vertex
// distal edge. That is eight vertices per spray frame: enough for a tapered
// tube with two curved segments that visibly bends along its length without
// spending a separate ring budget.
inline constexpr uint32_t branchRootSides = 3, branchMidSides = 3, branchTipSides = 2;
inline constexpr uint32_t branchVertices = branchRootSides + branchMidSides + branchTipSides;
inline constexpr uint32_t branchTriangles = branchRootSides*2 + 5;
inline constexpr uint32_t branches = sprays;
inline constexpr uint32_t branchBase = leafBase + leaves*4;
inline constexpr uint32_t shellIndexCount = (crownPieces*crownBands + stemPieces)*sides*6;
inline constexpr uint32_t sprayIndexStart = shellIndexCount;
inline constexpr uint32_t leafIndexStart = sprayIndexStart + sprays*6;
inline constexpr uint32_t branchIndexStart = leafIndexStart + leaves*6;
inline constexpr uint32_t indexCount = branchIndexStart + branches*branchTriangles*3;
inline constexpr uint32_t vertexCount = branchBase + branches*branchVertices;
constexpr std::array<uint16_t,indexCount> indices() {
    std::array<uint16_t,indexCount> result{};
    uint32_t base = 0;
    size_t i = 0;
    for (uint32_t part = 0; part < crownPieces+stemPieces; ++part) {
        const auto bands = part < crownPieces ? crownBands : 1;
        for (uint32_t row = 0; row < bands; ++row) for (uint32_t s = 0; s < sides; ++s) {
            const auto a = static_cast<uint16_t>(base + row*sides + s);
            const auto b = static_cast<uint16_t>(base + row*sides + (s+1)%sides);
            result[i++] = a;
            result[i++] = a + sides;
            result[i++] = b;
            result[i++] = b;
            result[i++] = a + sides;
            result[i++] = b + sides;
        }
        base += (bands+1)*sides;
    }
    for (uint32_t spray = 0; spray < sprays; ++spray) {
        const uint32_t a = sprayBase + 4*spray;
        result[i++] = a;
        result[i++] = a+2;
        result[i++] = a+1;
        result[i++] = a+1;
        result[i++] = a+2;
        result[i++] = a+3;
    }
    // The leaf tier is appended after the sprays so tree.vert can reject every
    // leaf vertex by distance before building its procedural bone. Leaves are
    // ordered by supporting frame so a spray can test whether its own complete
    // leaf set survived the stable LOD cut.
    for (uint32_t leaf = 0; leaf < leaves; ++leaf) {
        const uint32_t a = leafBase + 4*leaf;
        result[i++] = a;
        result[i++] = a+2;
        result[i++] = a+1;
        result[i++] = a+1;
        result[i++] = a+2;
        result[i++] = a+3;
    }
    // Bark branch tier: root triangle (0..2), mid triangle (3..5), then the
    // two distal edge vertices (6..7). The distal edge shares the branch tip
    // with the spray/leaf support pose in tree.vert.
    for (uint32_t branch = 0; branch < branches; ++branch) {
        const uint32_t a = branchBase + branch*branchVertices;
        for (uint32_t s = 0; s < branchRootSides; ++s) {
            const uint32_t r0 = a + s;
            const uint32_t r1 = a + (s+1)%branchRootSides;
            const uint32_t m0 = a + branchRootSides + s;
            const uint32_t m1 = a + branchRootSides + (s+1)%branchRootSides;
            result[i++] = r0;
            result[i++] = m0;
            result[i++] = r1;
            result[i++] = r1;
            result[i++] = m0;
            result[i++] = m1;
        }
        // Collapse the mid triangle onto the distal edge: side 0 spans both
        // edge vertices, side 1 collapses to the second edge vertex, and side
        // 2 spans back to the first. The edge midpoint is the support pivot.
        const uint32_t m0 = a + branchRootSides;
        const uint32_t m1 = m0 + 1, m2 = m0 + 2;
        const uint32_t t0 = a + branchRootSides + branchMidSides;
        const uint32_t t1 = t0 + 1;
        result[i++] = m0; result[i++] = m1; result[i++] = t0;
        result[i++] = m1; result[i++] = t1; result[i++] = t0;
        result[i++] = m1; result[i++] = m2; result[i++] = t1;
        result[i++] = m2; result[i++] = m0; result[i++] = t1;
        result[i++] = m0; result[i++] = t0; result[i++] = t1;
    }
    return result;
}
}
