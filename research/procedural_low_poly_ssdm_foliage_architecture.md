# Technical Architecture: Procedural Low-Poly Geometry, Continuous LOD & SSDM Foliage

## 1. Executive Summary & Architectural Philosophy

This architecture combines **procedural low-poly surface extraction**, **distance-driven continuous Level of Detail (CLOD)**, and **Screen-Space Displacement Mapping (SSDM)** to render dense, organic environments with high geometric efficiency and native support for future runtime destruction.

### Core Principle: Frequency Separation
Rather than forcing a single data representation to handle both macro topology and micro-detail, responsibilities are partitioned by spatial frequency:

1. **Macro & Meso Topology (Procedural Low-Poly Meshes):** Handles large-scale terrain, overhangs, rock formations, tree skeletons, and structural architecture. Generated on-demand per spatial chunk from lightweight procedural seeds and compact modification deltas.
2. **Continuous Resolution Scaling (Chunked SDF Extraction + Geomorphing):** Smoothly adapts polygon density to camera distance without discrete LOD popping.
3. **Micro-Detail & Silhouette Breakup (SSDM Foliage):** Handles sub-triangle organic detail (grass blades, moss, leaf clusters, bark crevices) entirely in screen space using world-space anchored heightfields/3D noise, writing perturbed depth (`gl_FragDepth`) for accurate self-occlusion and contact shadows.

---

## 2. End-to-End Rendering & Simulation Pipeline

```text
+-----------------------------------------------------------------------+
| 1. SOURCE TRUTH (CPU / Worker Thread)                                 |
|    - World Seed + Spatial Chunk Grid (8m x 8m x 8m)                   |
|    - Compact Modification Log (Craters, Carves, Severed Graph Edges)  |
+-----------------------------------+-----------------------------------+
                                    | (Dirty / Newly Visible Chunks)
                                    v
+-----------------------------------------------------------------------+
| 2. PROCEDURAL MESH EXTRACTION & LOD SELECTION (Worker / Compute)      |
|    - Evaluate 3D SDF + Deltas at Distance-Driven Stride (LOD 0..N)    |
|    - Extract Surface via Surface Nets / Dual Contouring               |
|    - Compute Smooth Gradient Normals + Geomorphing Morph Targets      |
+-----------------------------------+-----------------------------------+
                                    | (Upload Compact Vertex Buffers)
                                    v
+-----------------------------------------------------------------------+
| 3. GEOMETRY PRE-PASS -> G-BUFFER (Hardware Rasterizer)                |
|    - Vertex Shader: Distance-based Geomorphing (pos_fine -> pos_coarse)|
|    - Outputs:                                                         |
|      * RT0: World Position (or Linear Depth) + Material/Foliage ID    |
|      * RT1: Smooth Macro Normal (Octahedral Encoded) + Slope/AO       |
+-----------------------------------+-----------------------------------+
                                    | (Tiled Screen-Space Dispatch)
                                    v
+-----------------------------------------------------------------------+
| 4. SSDM FOLIAGE RAYMARCH PASS (Fragment / Compute Shader)             |
|    - Tile Culling: Skip tiles with FoliageID == 0                     |
|    - Raymarch World-Space Triplanar / 3D Noise Shell along Normal     |
|    - Step Count & Shell Height scaled by Camera Distance              |
|    - Outputs: Perturbed Albedo, Micro-Normal, Self-Shadow, FragDepth  |
+-----------------------------------+-----------------------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
| 5. DEFERRED LIGHTING & SCREEN-SPACE CONTACT SHADOWS                   |
|    - Evaluates PBR / Foliage Subsurface Scattering                    |
|    - Short screen-space raymarch against perturbed depth for shadows  |
+-----------------------------------------------------------------------+
```

---

## 3. Subsystem Deep-Dive

### 3.1 Procedural Source Truth & Destruction-Ready Storage
Never store dense, pre-baked world meshes in memory. Instead, represent the world as a deterministic mathematical function plus a compact list of runtime mutations:

* **Spatial Chunking:** Divide the world into fixed-size cubic chunks (e.g., $8 \times 8 \times 8\text{ m}$).
* **Deterministic SDF:** Base terrain and rock shapes are defined by layered 3D Simplex/Worley noise Signed Distance Fields:
  $$\text{SDF}_{\text{base}}(\mathbf{p}) = p_y - h(p_x, p_z) + \text{noise}_{3\text{D}}(\mathbf{p})$$
* **Mutation Deltas (Future Destruction):** When an explosion, dig, or structural break occurs, append a primitive operation (e.g., `SubtractSphere(center, radius)`) to the spatial hash buckets of overlapping chunks and mark those chunks `DIRTY`:
  $$\text{SDF}_{\text{final}}(\mathbf{p}) = \max\left(\text{SDF}_{\text{base}}(\mathbf{p}), -\text{SDF}_{\text{crater}}(\mathbf{p})\right)$$
* **Tree & Prop Graphs:** Store trees as lightweight node graphs (root $\to$ branches $\to$ twigs). Meshes are swept on the fly; severing a branch simply splits the graph and spawns a dynamic rigid body for the detached sub-tree.

### 3.2 Dynamic Resolution Scaling (Zero-Popping CLOD)
To transition smoothly from high-detail low-poly meshes near the player to coarse meshes in the distance:

1. **Stride-Based Extraction:** Each chunk evaluates its SDF on a grid resolution determined by its distance $d$ to the camera (e.g., $32^3$ cells at $d < 16\text{ m}$, $16^3$ at $16\text{–}48\text{ m}$, $8^3$ beyond $48\text{ m}$).
2. **Surface Nets / Dual Contouring:** Extract vertices inside active boundary cells. Surface Nets is ideal for low-poly aesthetics because vertex averaging produces clean, faceted yet organic silhouettes without Marching Cubes' thin sliver triangles.
3. **Vertex Shader Geomorphing:** Eliminate discrete LOD popping by storing two positions per vertex: its exact position at the current grid stride ($\mathbf{P}_{\text{fine}}$) and its snapped position at the next coarser stride ($\mathbf{P}_{\text{coarse}}$). In the vertex shader:
   $$\alpha = \text{clamp}\left(\frac{d - d_{\text{start}}}{d_{\text{end}} - d_{\text{start}}}, 0.0, 1.0\right)$$
   $$\mathbf{P}_{\text{render}} = \text{mix}(\mathbf{P}_{\text{fine}}, \mathbf{P}_{\text{coarse}}, \alpha)$$
4. **Seam Stitching (Transvoxel / Skirt Collapsing):** Snap border vertices of finer chunks to the exact grid positions of adjacent coarser chunks when $\alpha \to 1.0$ to prevent T-junction cracks.

### 3.3 Screen-Space Displacement Mapping (SSDM) Foliage
SSDM extrudes virtual micro-geometry outward from the rasterized low-poly G-Buffer without generating foliage triangles.

* **Extrusion Shell:** For pixels tagged with `FoliageID > 0`, define a virtual shell between the base surface $\mathbf{P}_0$ and $\mathbf{P}_0 + \mathbf{N} \cdot h_{\max}$, where $\mathbf{N}$ is the smooth vertex normal and $h_{\max}$ is the foliage height (e.g., $0.35\text{ m}$ for grass, $0.8\text{ m}$ for canopy foliage).
* **World-Space Anchoring (Critical):** Sample heightfields and 3D cellular leaf densities using continuous **3D world coordinates** (`worldPos.xyz`), **never** mesh UVs. When underlying chunks change LOD resolution or deform from destruction, grass blades and leaf clusters remain anchored in world space without sliding or swimming.
* **Depth Buffer Write (`gl_FragDepth`):** When the screen-space ray intersects the procedural blade/leaf density field at ray parameter $t$, project $\mathbf{P}_{\text{hit}} = \mathbf{P}_0 + \mathbf{V}_{\text{ray}} \cdot t$ into clip space and write the true depth. This allows grass to properly occlude character feet, rocks, and debris.

---

## 4. Performance Tips & Optimization Tricks

### 4.1 GPU & Shader Optimizations
1. **Tiled Foliage Classification (Avoid Full-Screen Raymarch):**
   * Divide the screen into $8 \times 8$ or $16 \times 16$ pixel tiles.
   * Run a lightweight classification pass (or use hardware stencil/hi-Z) to build a list of tiles containing at least one pixel with `FoliageID > 0`.
   * Sky pixels and bare rock tiles pay **zero** SSDM raymarch cost.
2. **Distance-Adaptive Raymarch Step Count:**
   * Scale raymarch iterations dynamically based on linear depth:
     * **0 – 10 m:** 12–16 linear steps + 2 binary refinement steps + `gl_FragDepth` output.
     * **10 – 30 m:** 4–6 linear steps, disable `gl_FragDepth` write (preserves Early-Z hardware optimizations on mid-ground meshes).
     * **> 30 m:** 0 raymarch steps—evaluate a single analytical BRDF lookup modulated by procedural noise albedo and subsurface sheen.
3. **Avoid `gl_FragDepth` When Unnecessary:**
   * Writing `gl_FragDepth` disables Early-Z culling on the GPU. Only enable it in the near-field foliage pass, and write `gl_FragDepth = gl_FragCoord.z` on ray misses (or use `EXT_frag_depth` / conservative depth `layout (depth_greater) out float gl_FragDepth;` in WebGL2/GLSL 300 es) so hardware depth optimizations remain active.
4. **Octahedral Normal Encoding:**
   * Pack 3D surface normals into two 16-bit floats (`RG16F`) using octahedral encoding. This cuts G-Buffer memory bandwidth by 33–50% while maintaining sub-degree precision for SSDM extrusion directions.

### 4.2 Procedural Generation & Memory Tricks
5. **Amortized Async Chunk Generation:**
   * Never extract meshes on the main render thread. Maintain a pool of Web Workers (or Compute Shaders) with a priority queue sorted by `distance * viewFrustumWeight`.
   * Budget a maximum of **1–2 chunk buffer uploads per frame** to guarantee flat 60/120 FPS frame times with zero GC or upload stalls.
6. **Zero-Allocation Ring Buffers for Chunk Geometry:**
   * Pre-allocate a single large `WebGLBuffer` (Vertex + Index) managed by a buddy allocator or fixed-slot pool. Sub-allocate chunk geometry with `bufferSubData` instead of creating/destroying WebGL buffer objects during movement or destruction.
7. **Dual Normals per Vertex (Faceted + Smooth):**
   * Low-poly art looks best with crisp, flat-shaded rock faces, but SSDM foliage needs smooth normals so grass shells don't split apart at sharp poly edges.
   * Store **flat face normals** for lighting the underlying rock, and **SDF gradient normals** ($\nabla \text{SDF} / \|\nabla \text{SDF}\|$) for SSDM extrusion direction. You get crisp low-poly aesthetics *and* seamless continuous foliage coverage.
8. **Procedural Foliage Masking via Vertex Attributes:**
   * Compute foliage eligibility at mesh extraction time rather than in the fragment shader:
     $$\text{GrassWeight} = \text{smoothstep}(0.55, 0.85, \mathbf{N}_{\text{sdf}} \cdot \mathbf{U}) \cdot (1.0 - \text{CraterScorchMask})$$
   * When an explosion carves a crater, the newly exposed steep walls naturally reject grass (`N · U` is low) while flat crater floors can dynamically regrow moss/grass over time by ticking `CraterScorchMask` toward `0.0`.

---

## 5. Recommended Implementation Milestones

| Phase | Deliverable | Key Validation Metric |
| :--- | :--- | :--- |
| **Phase 1** | Single-chunk SDF + Surface Nets extractor with dual normals (flat + gradient). | Clean low-poly rock/terrain rendering at 60 FPS. |
| **Phase 2** | Multi-chunk spatial grid with worker-thread generation and vertex shader geomorphing. | Zero visible popping or cracks when flying rapidly across chunk boundaries. |
| **Phase 3** | G-Buffer pre-pass + world-space triplanar SSDM grass/foliage raymarcher with distance LOD scaling. | Grass blades occlude dynamic objects cleanly; >30m foliage costs <0.3 ms. |
| **Phase 4** | Runtime SDF CSG operations (`SubtractSphere`) + dirty-chunk re-extraction + debris rigid bodies. | Seamless crater carving with automatic foliage slope recalculation. |