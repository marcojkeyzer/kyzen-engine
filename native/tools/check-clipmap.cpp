#include "terrain-chunks.hpp"
#include "tree-mesh.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <limits>

namespace {
void expect(bool result, const char* message = "Chunk topology mismatch") {
    if (!result) { std::cerr << message << '\n'; std::exit(1); }
}
bool sameLeaf(const chunks::Leaf& a, const chunks::Leaf& b) {
    return a.level == b.level && a.x == b.x && a.z == b.z && a.size == b.size;
}
bool contains(const chunks::Leaf& leaf, float x, float z) {
    return x >= leaf.x && x <= leaf.x + leaf.size && z >= leaf.z && z <= leaf.z + leaf.size;
}
chunks::Leaf leafAt(float x, float z, float eyeX, float eyeZ, int detail) {
    const float root = chunks::rootSize(detail);
    const float eyeRootX = std::floor(eyeX / root), eyeRootZ = std::floor(eyeZ / root);
    const float rootX = std::clamp(std::floor(x / root), eyeRootX - chunks::rootSpan, eyeRootX + chunks::rootSpan);
    const float rootZ = std::clamp(std::floor(z / root), eyeRootZ - chunks::rootSpan, eyeRootZ + chunks::rootSpan);
    float originX = rootX * root, originZ = rootZ * root;
    int level = chunks::rootLevel(detail);
    for (int i = 0; i < 16; ++i) {
        const float size = chunks::chunkSize(detail, level);
        const float distance = chunks::boxDistance(eyeX, eyeZ, originX, originZ, size);
        if (!chunks::split(detail, level, distance)) break;
        const float half = 0.5f * size;
        if (x >= originX + half) originX += half;
        if (z >= originZ + half) originZ += half;
        --level;
    }
    return {level, originX, originZ, chunks::chunkSize(detail, level)};
}
float syntheticHeight(float x, float z) {
    return 0.000031f*x*x + 0.000017f*z*z + 7.0f*std::sin(x*0.013f) + 3.0f*std::cos(z*0.021f);
}
float sampledTop(const chunks::Leaf& leaf, float x, float z) {
    const float step = leaf.size / chunks::cells;
    const int ix = std::clamp(int(std::floor((x-leaf.x)/step)), 0, chunks::cells-1);
    const int iz = std::clamp(int(std::floor((z-leaf.z)/step)), 0, chunks::cells-1);
    const float fx = std::clamp((x-(leaf.x+ix*step))/step, 0.0f, 1.0f);
    const float fz = std::clamp((z-(leaf.z+iz*step))/step, 0.0f, 1.0f);
    const float x0 = leaf.x+ix*step, z0 = leaf.z+iz*step;
    const float v00 = syntheticHeight(x0,z0), v10 = syntheticHeight(x0+step,z0);
    const float v01 = syntheticHeight(x0,z0+step), v11 = syntheticHeight(x0+step,z0+step);
    if (fx+fz > 1.0f)
        return v01*(1.0f-fx)+v10*(1.0f-fz)+v11*(fx+fz-1.0f);
    return v10*fx+v01*fz+v00*(1.0f-fx-fz);
}
bool powerOfTwoRatio(float a, float b) {
    const float ratio = std::max(a,b)/std::min(a,b);
    const float log = std::log2(ratio);
    return std::abs(log- std::round(log)) < 1e-5f;
}
float mixf(float a, float b, float t) { return a*(1.0f-t)+b*t; }
bool onBoundary(const chunks::Leaf& leaf, float x, float z) {
    const float step = leaf.size / chunks::cells;
    const float tolerance = std::max(1e-4f, step*1e-4f);
    return std::abs(x-leaf.x) <= tolerance || std::abs(x-(leaf.x+leaf.size)) <= tolerance ||
        std::abs(z-leaf.z) <= tolerance || std::abs(z-(leaf.z+leaf.size)) <= tolerance;
}
// CPU mirror of terrainCoarsestAt in terrain-chunks.glsl.
chunks::Leaf coarsestAt(const chunks::Leaf& own, float x, float z, float eyeX, float eyeZ, int detail) {
    if (!onBoundary(own,x,z)) return own;
    chunks::Leaf best = own;
    const float radius = std::max((own.size/chunks::cells)*0.25f, 1e-4f);
    constexpr std::array<std::array<float,2>,8> directions{{
        {1,0},{-1,0},{0,1},{0,-1},{1,1},{1,-1},{-1,1},{-1,-1}}};
    for (const auto& direction : directions) {
        const auto candidate = leafAt(x+direction[0]*radius,z+direction[1]*radius,eyeX,eyeZ,detail);
        if (contains(candidate,x,z) && candidate.level > best.level) best = candidate;
    }
    return best;
}
struct EdgeSegment {
    float ax{}, az{}, bx{}, bz{}, t{};
    bool corner{}, aCorner{}, bCorner{};
};
// CPU mirror of terrainEdgeSegment in terrain-chunks.glsl.
EdgeSegment edgeSegment(const chunks::Leaf& leaf, float x, float z) {
    const float step = leaf.size / chunks::cells;
    const float tolerance = std::max(1e-4f, step*1e-4f);
    const bool west = std::abs(x-leaf.x) <= tolerance;
    const bool east = std::abs(x-(leaf.x+leaf.size)) <= tolerance;
    const bool south = std::abs(z-leaf.z) <= tolerance;
    const bool north = std::abs(z-(leaf.z+leaf.size)) <= tolerance;
    if ((west || east) && (south || north))
        return {x,z,x,z,0.0f,true,false,false};
    if (west || east) {
        const float edgeX = west ? leaf.x : leaf.x+leaf.size;
        const float local = (z-leaf.z)/step;
        const float k = std::clamp(std::floor(local),0.0f,float(chunks::cells-1));
        return {edgeX,leaf.z+k*step,edgeX,leaf.z+(k+1.0f)*step,
            std::clamp(local-k,0.0f,1.0f),false,k==0.0f,k+1.0f==float(chunks::cells)};
    }
    if (south || north) {
        const float edgeZ = south ? leaf.z : leaf.z+leaf.size;
        const float local = (x-leaf.x)/step;
        const float k = std::clamp(std::floor(local),0.0f,float(chunks::cells-1));
        return {leaf.x+k*step,edgeZ,leaf.x+(k+1.0f)*step,edgeZ,
            std::clamp(local-k,0.0f,1.0f),false,k==0.0f,k+1.0f==float(chunks::cells)};
    }
    return {x,z,x,z,0.0f,true,false,false};
}
float vertexHeight(const chunks::Leaf& leaf, float x, float z, float eyeX, float eyeZ, int detail);
// One corner path per level, exactly like the shader's fixed-size stack.
float edgeClimb(const chunks::Leaf& leaf, float x, float z, float eyeX, float eyeZ, int detail) {
    const auto coarse = coarsestAt(leaf,x,z,eyeX,eyeZ,detail);
    const auto& use = coarse.level > leaf.level ? coarse : leaf;
    const auto edge = edgeSegment(use,x,z);
    if (edge.corner) return syntheticHeight(x,z);
    const float ha = syntheticHeight(edge.ax,edge.az);
    const float hb = syntheticHeight(edge.bx,edge.bz);
    if (edge.aCorner && (1.0f-edge.t) > 0.0f)
        return vertexHeight(use,edge.ax,edge.az,eyeX,eyeZ,detail)*(1.0f-edge.t)+hb*edge.t;
    if (edge.bCorner && edge.t > 0.0f)
        return ha*(1.0f-edge.t)+vertexHeight(use,edge.bx,edge.bz,eyeX,eyeZ,detail)*edge.t;
    return mixf(ha,hb,edge.t);
}
float vertexHeight(const chunks::Leaf& leaf, float x, float z, float eyeX, float eyeZ, int detail) {
    if (!onBoundary(leaf,x,z)) return syntheticHeight(x,z);
    return edgeClimb(leaf,x,z,eyeX,eyeZ,detail);
}
// The height a leaf actually renders on one of its own boundary edges. The
// bracketing vertices may themselves be stitched corners from a coarser level.
float leafEdgeHeight(const chunks::Leaf& leaf, float x, float z, float eyeX, float eyeZ, int detail) {
    const auto edge = edgeSegment(leaf,x,z);
    if (edge.corner) return vertexHeight(leaf,x,z,eyeX,eyeZ,detail);
    return mixf(vertexHeight(leaf,edge.ax,edge.az,eyeX,eyeZ,detail),
        vertexHeight(leaf,edge.bx,edge.bz,eyeX,eyeZ,detail),edge.t);
}
bool sameLeaves(const std::vector<chunks::Leaf>& a, const std::vector<chunks::Leaf>& b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) if (!sameLeaf(a[i],b[i])) return false;
    return true;
}
struct SeamSample { chunks::Leaf leaf; float x, z; };
}

int main() {
    using namespace chunks;
    const auto data = indices();
    expect(data.size() == indexCount);
    expect(vertexCount == 289 && indexCount == 1536 && chunkTriangles == 512);
    for (int z = 0; z < cells; ++z) for (int x = 0; x < cells; ++x) {
        const auto start = static_cast<size_t>(6*(z*cells+x));
        const auto a = static_cast<uint16_t>(z*side+x);
        const std::array expected{a, uint16_t(a+side), uint16_t(a+1),
            uint16_t(a+1), uint16_t(a+side), uint16_t(a+side+1)};
        for (int j = 0; j < 6; ++j) expect(data[start+j] == expected[j]);
    }
    std::array<bool, vertexCount> chunkUsed{};
    for (auto index : data) { expect(index < vertexCount); chunkUsed[index] = true; }
    expect(std::all_of(chunkUsed.begin(),chunkUsed.end(),[](bool v){return v;}));

    for (int detail = 0; detail <= 2; ++detail) {
        expect(std::abs(rootSize(detail) - 32768.0f) < 1e-3f);
        expect(maxStep(detail) == 2048.0f);
        for (float eyeX : {-12345.25f, -0.01f, 0.0f, 3050.0f, 12000.0f})
        for (float eyeZ : {-9000.0f, -0.01f, 0.0f, 1720.0f, 16000.0f}) {
            std::vector<Leaf> leaves;
            selectLeaves(eyeX,eyeZ,detail,leaves);
            expect(!leaves.empty());
            expect(leaves.size() <= maxChunks);
            expect(leaves.size() * chunkTriangles < 327000);
            float minX = leaves.front().x, maxX = leaves.front().x+leaves.front().size;
            float minZ = leaves.front().z, maxZ = leaves.front().z+leaves.front().size;
            for (size_t i = 0; i < leaves.size(); ++i) {
                const auto& leaf = leaves[i];
                expect(leaf.level >= 0 && leaf.level <= rootLevel(detail));
                expect(leaf.size == chunkSize(detail,leaf.level));
                expect(std::abs(leaf.x / leaf.size - std::round(leaf.x / leaf.size)) < 1e-4f);
                expect(std::abs(leaf.z / leaf.size - std::round(leaf.z / leaf.size)) < 1e-4f);
                minX = std::min(minX,leaf.x); maxX = std::max(maxX,leaf.x+leaf.size);
                minZ = std::min(minZ,leaf.z); maxZ = std::max(maxZ,leaf.z+leaf.size);
                for (size_t j = 0; j < i; ++j) {
                    const auto& other = leaves[j];
                    const bool overlap = leaf.x < other.x+other.size && other.x < leaf.x+leaf.size &&
                        leaf.z < other.z+other.size && other.z < leaf.z+leaf.size;
                    expect(!overlap, "Selected chunks overlap");
                }
            }
            // The 5x5 root neighbourhood must reach well past the 10 km canopy.
            expect(minX <= eyeX - 10000.0f && maxX >= eyeX + 10000.0f);
            expect(minZ <= eyeZ - 10000.0f && maxZ >= eyeZ + 10000.0f);
            for (int j = -6; j <= 6; ++j) for (int i = -6; i <= 6; ++i) {
                const float x = eyeX + i * 617.25f + 3.5f, z = eyeZ + j * 541.75f - 2.5f;
                const auto found = leafAt(x,z,eyeX,eyeZ,detail);
                bool present = false;
                for (const auto& leaf : leaves) if (sameLeaf(leaf,found) && contains(leaf,x,z)) present = true;
                expect(present, "CPU leaf-at disagrees with the selected leaf set");
            }
        }
    }

    // A fixed probe follows one selected top triangle. Eye translations that do
    // not cross a split boundary leave its leaf and sampled height bit-exact;
    // height changes are therefore discrete selection events, not interior
    // morph. The transect also proves the test actually holds a chunk across
    // multiple eye positions before switching.
    {
        const int detail = 1;
        const float x = 31.3f, z = 18.7f;
        Leaf previous = leafAt(x,z,0.0f,0.0f,detail);
        float previousHeight = sampledTop(previous,x,z);
        int stablePairs = 0, leafChanges = 0, morphChanges = 0;
        for (int i = 1; i <= 1200; ++i) {
            const float eye = 0.25f * i;
            const Leaf current = leafAt(x,z,eye,0.0f,detail);
            const float h = sampledTop(current,x,z);
            if (sameLeaf(previous,current)) {
                ++stablePairs;
                if (!(h == previousHeight)) ++morphChanges;
            } else {
                ++leafChanges;
                expect(powerOfTwoRatio(previous.size,current.size), "Chunk LOD change is not a power of two");
            }
            previous = current;
            previousHeight = h;
        }
        expect(stablePairs > 300, "Fixture did not hold the same chunk under eye translations");
        expect(leafChanges > 0, "Fixture never crossed a discrete chunk LOD change");
        expect(morphChanges == 0, "A selected chunk changed height inside its interior");
    }
    // Boundary seams: every boundary vertex of every selected leaf is shared
    // exactly with each touching leaf, including T junctions and corners where
    // one or two coarser edges meet. No skirt geometry participates.
    {
        int coincidences = 0, cornerCoincidences = 0, tJunctions = 0;
        for (int detail = 0; detail <= 2; ++detail)
        for (const auto& eye : std::array<std::array<float,2>,3>{{{{0,0}},{{3050,1720}},{{12000,-9000}}}}) {
            std::vector<Leaf> leaves;
            selectLeaves(eye[0],eye[1],detail,leaves);
            for (const auto& leaf : leaves) {
                const float step = leaf.size / cells;
                for (int edge = 0; edge < 4; ++edge) {
                    for (int k = 0; k <= cells; ++k) {
                        const float t = float(k);
                        const float x = edge == 0 || edge == 2 ? leaf.x+t*step :
                            edge == 1 ? leaf.x+leaf.size : leaf.x;
                        const float z = edge == 0 ? leaf.z : edge == 1 ? leaf.z+t*step :
                            edge == 2 ? leaf.z+leaf.size : leaf.z;
                        if (!onBoundary(leaf,x,z)) continue;
                        const float expected = leafEdgeHeight(leaf,x,z,eye[0],eye[1],detail);
                        int touching = 0;
                        bool coarseX = false, coarseZ = false;
                        for (const auto& other : leaves) {
                            if (!onBoundary(other,x,z) || !contains(other,x,z)) continue;
                            ++touching;
                            const float actual = leafEdgeHeight(other,x,z,eye[0],eye[1],detail);
                            if (!(actual == expected)) {
                                std::cerr << "seam detail=" << detail << " eye=" << eye[0] << "," << eye[1]
                                    << " p=" << x << "," << z << " leaf L" << leaf.level << " " << leaf.x << "," << leaf.z << " size " << leaf.size
                                    << " other L" << other.level << " " << other.x << "," << other.z << " size " << other.size
                                    << " expected " << expected << " actual " << actual << "\n";
                                expect(false, "Selected leaves disagree on a boundary height");
                            }
                            ++coincidences;
                            if (other.level > leaf.level) {
                                if (std::abs(x-other.x) <= 1e-4f || std::abs(x-(other.x+other.size)) <= 1e-4f) coarseX = true;
                                if (std::abs(z-other.z) <= 1e-4f || std::abs(z-(other.z+other.size)) <= 1e-4f) coarseZ = true;
                            }
                        }
                        if (touching >= 3) ++tJunctions;
                        if (coarseX && coarseZ) ++cornerCoincidences;
                    }
                }
            }
        }
        expect(coincidences > 0, "Seam fixture found no shared boundary vertices");
        expect(cornerCoincidences > 0, "Seam fixture did not exercise a two-coarser-edge corner");
        expect(tJunctions > 0, "Seam fixture did not exercise a T junction");
    }

    // A fixed leaf set and its neighbour topology must keep every boundary
    // height bit-exact under eye translations. Rebuild the samples only when
    // the full selected leaf list changes, so unchanged topology is compared.
    {
        const int detail = 1;
        std::vector<Leaf> previousLeaves;
        std::vector<SeamSample> samples;
        std::vector<float> previousHeights;
        int stableTopologyPairs = 0, changedHeights = 0;
        for (int i = 0; i <= 900; ++i) {
            const float eye = 0.25f * i;
            std::vector<Leaf> leaves;
            selectLeaves(eye,0.0f,detail,leaves);
            if (!previousLeaves.empty() && sameLeaves(leaves,previousLeaves)) {
                ++stableTopologyPairs;
                for (size_t j = 0; j < samples.size(); ++j) {
                    const auto& sample = samples[j];
                    const float h = leafEdgeHeight(sample.leaf,sample.x,sample.z,eye,0.0f,detail);
                    if (!(h == previousHeights[j])) ++changedHeights;
                }
                continue;
            }
            previousLeaves = leaves;
            samples.clear();
            for (const auto& leaf : leaves) {
                const float step = leaf.size / cells;
                for (int k = 0; k < cells; ++k) {
                    samples.push_back({leaf,leaf.x+k*step,leaf.z});
                    samples.push_back({leaf,leaf.x+k*step,leaf.z+leaf.size});
                    samples.push_back({leaf,leaf.x,leaf.z+k*step});
                    samples.push_back({leaf,leaf.x+leaf.size,leaf.z+k*step});
                }
            }
            previousHeights.resize(samples.size());
            for (size_t j = 0; j < samples.size(); ++j)
                previousHeights[j] = leafEdgeHeight(samples[j].leaf,samples[j].x,samples[j].z,eye,0.0f,detail);
        }
        expect(stableTopologyPairs > 100, "Fixture did not hold a complete leaf/neighbour topology");
        expect(changedHeights == 0, "A boundary height changed inside an unchanged leaf topology");
    }

    // Pinned to the numeric ID bases in tree.vert. The shader cannot include
    // this header, so these literals are duplicated on purpose: the contract
    // fails if either the mesh or the shader base offsets drift.
    constexpr uint32_t shaderShellVertices = 144;
    constexpr uint32_t shaderSprayBase = 144;
    constexpr uint32_t shaderLeafBase = 240;
    constexpr uint32_t shaderBranches = 24;
    constexpr uint32_t shaderBranchBase = 1008;
    constexpr uint32_t shaderBranchVertices = 8;
    constexpr uint32_t shaderLeavesPerBranch = 8;
    constexpr uint32_t leavesPerBranch = treeMesh::leavesPerBranch;
    expect(leavesPerBranch == shaderLeavesPerBranch);
    expect(treeMesh::shellVertices == shaderShellVertices);
    expect(treeMesh::sprayBase == shaderSprayBase);
    expect(treeMesh::leafBase == shaderLeafBase);
    expect(treeMesh::sprays == shaderBranches);
    expect(treeMesh::leaves == shaderBranches*leavesPerBranch);
    expect(treeMesh::leafBase == treeMesh::sprayBase + 4*treeMesh::sprays);
    expect(treeMesh::branchBase == treeMesh::leafBase + 4*treeMesh::leaves);
    expect(treeMesh::branchBase == shaderBranchBase);
    expect(treeMesh::branches == shaderBranches);
    expect(treeMesh::branches == treeMesh::sprays);
    expect(treeMesh::branchVertices == shaderBranchVertices);
    expect(treeMesh::branchTriangles == 11);
    expect(treeMesh::branchIndexStart == treeMesh::leafIndexStart +
        treeMesh::leaves*6);
    expect(treeMesh::indexCount == treeMesh::branchIndexStart +
        treeMesh::branches*treeMesh::branchTriangles*3);
    expect(treeMesh::vertexCount == treeMesh::branchBase +
        treeMesh::branches*treeMesh::branchVertices);
    // The foreground bark tier must stay bounded even as leaf cards change.
    expect(treeMesh::branches*treeMesh::branchVertices <= 200);
    expect(treeMesh::leaves == treeMesh::sprays*leavesPerBranch);
    std::array<bool,treeMesh::vertexCount> used{};
    constexpr auto tree = treeMesh::indices();
    const auto sprayStart = treeMesh::sprayIndexStart;
    for (uint32_t branch = 0; branch < shaderBranches; ++branch) {
        // Every branch owns one four-vertex spray card at its own ID base.
        const auto spray = treeMesh::sprayBase + 4*branch;
        const auto sprayIndex = sprayStart + branch*6;
        const std::array sprayExpected{spray,spray+2,spray+1,spray+1,spray+2,spray+3};
        for (int j = 0; j < 6; ++j) expect(tree[sprayIndex+j] == sprayExpected[j]);
        for (uint32_t slot = 0; slot < leavesPerBranch; ++slot) {
            // tree.vert decodes leaf = (id-leafBase)/4, then boneIndex = leaf/leavesPerBranch.
            // Pin that exact spray-frame ordering and each four-vertex quad.
            const uint32_t leaf = branch*leavesPerBranch + slot;
            const auto a = treeMesh::leafBase + 4*leaf;
            for (uint32_t k = 0; k < 4; ++k) {
                const uint32_t vertex = a + k;
                const uint32_t decoded = (vertex - shaderLeafBase)/4;
                expect(decoded == leaf);
                expect(decoded/leavesPerBranch == branch);
                expect(decoded%leavesPerBranch == slot);
            }
            const auto start = treeMesh::leafIndexStart + leaf*6;
            const std::array expected{a,a+2,a+1,a+1,a+2,a+3};
            for (int j = 0; j < 6; ++j) expect(tree[start+j] == expected[j]);
        }
    }
    // Foreground bark branches are appended after the leaves. Each branch
    // owns its own eight-vertex tube: three root, three mid and two distal
    // edge vertices. Pin the exact GLSL decode (id-branchBase)/8 and the
    // root->mid->collapsed-tip index order so the CPU and shader cannot drift.
    for (uint32_t branch = 0; branch < treeMesh::branches; ++branch) {
        const uint32_t a = treeMesh::branchBase + branch*treeMesh::branchVertices;
        for (uint32_t k = 0; k < treeMesh::branchVertices; ++k) {
            const uint32_t vertex = a + k;
            expect((vertex - shaderBranchBase)/shaderBranchVertices == branch);
            expect((vertex - shaderBranchBase)%shaderBranchVertices == k);
        }
        const uint16_t r0 = static_cast<uint16_t>(a);
        const uint16_t r1 = static_cast<uint16_t>(a + 1);
        const uint16_t r2 = static_cast<uint16_t>(a + 2);
        const uint16_t m0 = static_cast<uint16_t>(a + treeMesh::branchRootSides);
        const uint16_t m1 = static_cast<uint16_t>(m0 + 1);
        const uint16_t m2 = static_cast<uint16_t>(m0 + 2);
        const uint16_t t0 = static_cast<uint16_t>(m0 + treeMesh::branchMidSides);
        const uint16_t t1 = static_cast<uint16_t>(t0 + 1);
        const std::array<uint16_t,33> expected{
            r0,m0,r1, r1,m0,m1,
            r1,m1,r2, r2,m1,m2,
            r2,m2,r0, r0,m2,m0,
            m0,m1,t0, m1,t1,t0,
            m1,m2,t1, m2,m0,t1,
            m0,t0,t1};
        const auto start = treeMesh::branchIndexStart +
            branch*treeMesh::branchTriangles*3;
        for (uint32_t j = 0; j < expected.size(); ++j)
            expect(tree[start+j] == expected[j]);
    }
    for (size_t i = 0; i < tree.size(); i += 3) {
        expect(tree[i] != tree[i+1] && tree[i] != tree[i+2] && tree[i+1] != tree[i+2]);
        for (size_t j = i; j < i+3; ++j) {
            expect(tree[j] < used.size());
            used[tree[j]] = true;
        }
    }
    expect(std::all_of(used.begin(),used.end(),[](bool vertex) { return vertex; }));
    std::cout << "Fixed terrain chunks, shared top triangles, tree, leaf and bark branch topology pass\n";
}
