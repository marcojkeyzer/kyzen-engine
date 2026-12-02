# Technical Breakdown: Screen-Space Displacement Mapping (SSDM) for Real-Time Foliage & Open Worlds

This document details the rendering pipeline, shader mathematics, memory layout, and artifact-resolution techniques implemented in `ssdm_nature_diorama.html`. Unlike traditional parallax occlusion mapping (POM)—which raymarches inside a flat tangent-space plane and cannot alter object silhouettes or depth buffers—or hardware tessellation—which is bound to base mesh topology—**Two-Pass Deferred SSDM** decouples geometric detail from world-space vertex counts by displacing an indexed screen-space triangle grid in 3D world space.

---

## 1. Core Pipeline Architecture (Four-Stage Frame Graph)

Because SSDM operates on screen-space samples rather than world-space triangle density, its per-frame cost is $O(\text{Viewport Pixels})$ rather than $O(\text{World Area})$. Across a $100\text{ km} \times 100\text{ km}$ map, each frame executes four distinct GPU passes:

### Pass 0: Camera-Centered Sliding World-Space Trail Buffer
* **Target:** Ping-pong `RGBA16F` render targets ($256 \times 256$).
* **Concept:** Rather than baking dynamic footsteps or flattened grass into repeating material textures (which would duplicate deformations across every UV tile), dynamic deformation is stored in a non-repeating world-space window ($64\text{ m} \times 64\text{ m}$) centered on the camera's XZ position.
* **Reprojection & Decay:** Each frame samples the previous frame's trail buffer by transforming world XZ into previous window UVs:
  $$\mathbf{uv}_{\text{prev}} = \frac{\mathbf{P}_{xz} - \mathbf{O}_{\text{prev}}}{S_{\text{window}}}$$
  Any texel outside $[0, 1]^2$ initializes to `0.0` (preventing edge wrapping). Existing values decay linearly (`prevVal - uDt * 0.08`) for organic grass spring-back before stamping the interactive orb's radial footprint.

### Pass 1: Coarse Geometry G-Buffer Pass (`4 × RGBA16F` MRT)
* **Inputs:**
  * A camera-snapped radial **Clipmap Terrain** ($220 \times 220$ vertices with non-linear power distribution $\text{sign}(t)|t|^{2.8} \cdot 16000\text{ m}$) so vertex density concentrates near the camera while reaching the horizon.
  * **Streamed Instanced Trees:** CPU frustum- and radius-culled instances across three procedural archetypes (*Broadleaf Oak*, *Alpine Conifer Pine*, *Silver Birch*), uploaded via `DYNAMIC_DRAW` instance buffers (`vec4 aInstPosScale`, `float aInstYaw`).
* **Camera-Relative Precision Trick:** At $\pm 50,000\text{ m}$, storing raw world coordinates in 16-bit half-floats (`RGBA16F`) suffers from ~32 m quantization steps. Pass 1 subtracts the camera position in the vertex shader (`vCamRelPos = worldPos - uCamPos`) before writing to the G-Buffer, preserving **sub-millimeter precision** everywhere in the $100\text{ km} \times 100\text{ km}$ world.
* **MRT Layout (All configured with `gl.NEAREST`):**
  1. `RT0 (gColorHeight)`: `rgb` = linear albedo, `a` = normalized height $h \in [0, 1]$.
  2. `RT1 (gNormalLayer)`: `rgb` = world-space unit normal $\mathbf{N}$, `a` = discrete material/biome sub-layer ID (`0..12`).
  3. `RT2 (gCamRelPosMat)`: `rgb` = camera-relative position $\mathbf{P}_{\text{rel}}$, `a` = macro material ID (`-1.0` = sky, `0.0` = terrain, `1.0` = oak/pine bark, `2.0` = oak leaves, `4.0` = pine needles, `5.0` = birch bark, `6.0` = birch leaves).
  4. `RT3 (gDispParams)`: `r` = displacement scale (meters), `g` = wind susceptibility weight, `b` = trail flatten factor, `a` = reserved.

### Pass 1.5: $8 \times 8$ Screen-Tile Classification Pre-Pass
* **Target:** `RGBA8` texture at $\lceil W / 8 \rceil \times \lceil H / 8 \rceil$ resolution.
* **Optimization:** Samples `gBufferPos.a` across $8 \times 8$ pixel blocks. Tiles containing only sky (`matId < -0.5`) write `0.0`. In Pass 2, any screen-grid vertex landing in an inactive tile is immediately thrown outside the clip volume (`gl_Position = vec4(2.0, 2.0, 2.0, 1.0)`), allowing the GPU's primitive assembly to discard sky triangles before rasterization.

### Pass 2: Indexed Shared-Vertex Screen-Space Displacement
* **Mesh:** A static, pre-indexed 2D grid (`gl.drawElements`) spanning screen UVs $[0, 1]^2$ at configurable cell steps (`1px`, `2px`, or `4px`).
* **Why Indexed Shared Vertices Matter:** A naive non-indexed quad soup computes displacement $6\times$ per shared corner. Using an indexed grid (`(cols + 1) * (rows + 1)` vertices) evaluates every displaced screen point **once** and shares it across up to 6 adjacent triangles.
* **World-Space Reprojection:** In `pass2VS`, each grid vertex fetches its G-Buffer sample via `texelFetch`, computes its 3D world-space offset (surface normal extrusion + gusty wind + radial orb repulsion), and projects the new 3D point back through `uViewProj`:
  $$\mathbf{P}_{\text{displaced}} = \mathbf{P}_{\text{world}} + \mathbf{N} \cdot h_{\text{final}} + \mathbf{W}_{\text{wind}} + \mathbf{R}_{\text{orb}}$$
  $$\mathbf{v}_{\text{clip}} = \mathbf{M}_{\text{ViewProj}} \begin{bmatrix} \mathbf{P}_{\text{displaced}} \\ 1 \end{bmatrix}$$

---

## 2. Procedural Botanical Assets & Non-Overlapping Texture Packing

To prevent muddy alpha-blended foliage transitions and repeating 2D patterns, the texture pipeline enforces two strict constraints:

1. **Toroidal Non-Overlapping Circle Packing (`packNonOverlappingCircles`):**
   * Bushes, wildflowers, lavender spikes, fescue tussocks, and river pebbles are placed into $1024 \times 1024$ (`TEXTURE_2D_ARRAY`) tiles using a toroidal wrap-around distance test ($\Delta x = \min(|x_1 - x_2|, S - |x_1 - x_2|)$) so elements never intersect each other or clip across tile boundaries.
2. **Exclusive 1-of-10 Ground Layer Selection (`chooseExclusiveGroundLayer`):**
   * Instead of linear splat blending (`mix(texA, texB, w)`), which averages peaks into flat mush, ground biomes are partitioned using **warped Voronoi cells** and **analytic tree-trunk distance** (`nearestTreeDist(xz) < 3.6m`). Every pixel evaluates **exactly one** integer slice of the `TEXTURE_2D_ARRAY`, guaranteeing zero texture overlap and only 1 texture fetch per terrain pixel.
3. **Material-Specific Physics:**
   * Stationary materials such as **Soil & River Pebbles** (`layer 9`) assign `windWeight = 0.0`, while grasses (`1.0`), wildflowers (`0.75`), bushes (`0.45`), and tree-base duff (`0.05`) sway proportionally to their physical stiffness.

---

## 3. Critical Artifacts & Engineering Fixes

Displacing a continuous screen-space grid in 3D creates unique geometric failure modes that do not exist in standard forward rendering. Below are the specific fixes implemented to keep silhouettes and transitions clean:

| Artifact / Failure Mode | Root Cause in SSDM | Implemented Fix |
| :--- | :--- | :--- |
| **1. Silhouette-to-Origin & Sky Stretching** | Hardware `LINEAR` filtering on G-Buffer textures averages sky (`matId = -1.0`, `pos = 0`) with foreground mesh edges (`matId = 2.0`), creating phantom vertices near `(0,0,0)` that stretch triangles across the screen. | All G-Buffer MRT attachments use **`gl.NEAREST`** and **`texelFetch()`**, completely eliminating cross-edge texel interpolation. |
| **2. Circular Punch-Through "Holes" on Flowers & Bushes** | Steep radial height steps cause front-facing displaced triangles to project *higher* on screen than their upper neighbors, flipping 2D screen-space triangle winding from CCW to CW. With `gl.CULL_FACE` enabled, the GPU drops front faces, revealing the sky behind the terrain. | **1)** Wide **cosine-bell radial height skirts** (`skirtR = 1.48 * r`) keep displaced slopes gentle.<br>**2)** **`gl.disable(gl.CULL_FACE)`** during Pass 2 (with `gl.DEPTH_TEST` active) ensures folded front slopes still rasterize with valid depth occlusion. |
| **3. Spiky Extruding Fins on Tree & Canopy Silhouettes** | Outward normal extrusion near an object's silhouette edge pushes screen-grid vertices *outside* the object's original G-Buffer silhouette, pulling adjacent background/sky grid cells into jagged fins. | **2-Texel Cross-Neighborhood Silhouette Taper (`silhouetteFade`):** In `pass2VS`, samples 4 neighbors at $\pm 2\text{ px}$. If `abs(nMat - matId) > 0.25` or `abs(nDepth - centerDepth) > 0.55`, displacement smoothly tapers to `0.0` right at the silhouette boundary. |
| **4. Vertical Cliffs Between Tall Grass & Flat Soil Patches** | Where a tall grass/bush Voronoi patch (`disp = 0.46 m`) borders a flat soil/pebble patch (`disp = 0.0 m`), the screen grid bridges the sudden height step with a stretched vertical wall. | **Biome Border Attenuation:** For terrain (`matId < 0.5`), if a 2-texel neighbor has a different `subLayer` (`abs(nNormL.a - normL.a) > 0.25`), `silhouetteFade` drops to `0.0`, grounding foliage cleanly at patch edges. |
| **5. Zero-Height Texture Stretching** | Low-value height noise (`rawH < 0.04`) on flat dirt/duff still lifts vertices slightly when multiplied by large displacement scales. | **Height Presence Gate:** `smoothstep(0.03, 0.14, colH.a)` locks near-zero texels strictly to the base surface. |
| **6. Screen-Grid Tearing Across Depth Discontinuities** | Triangles whose three vertices land on different depth layers (e.g., a foreground branch and background hill) stretch across the gap. | **Derivative Bridge Culling (`pass2FS`):** Measures world-space screen derivatives `max(length(dFdx(vCamRelPos)), length(dFdy(vCamRelPos)))` and `discard`s fragments whose edge jump exceeds a depth-scaled threshold (`jumpLimit`). |
| **7. Black Ring & Height Bleeding on the Interactive Orb** | Rendering the orb into the G-Buffer caused surrounding grass grid triangles to either inherit orb height or get `discard`ed across the orb's depth step, leaving a black halo. | **Decoupled Forward Orb Pass (`orbProg`):** The orb is excluded from Pass 1's G-Buffer so the terrain beneath it remains continuous. After Pass 2 writes displaced depth to the hardware depth buffer, `orbProg` renders the polygonal sphere with `gl.DEPTH_TEST` enabled—letting displaced grass blades part cleanly around a crisp sphere. |
| **8. Inverted Tree & Canopy Faces** | Clockwise index ordering on procedural tubes and canopy ellipsoids caused `gl.CULL_FACE` to cull front-facing bark and leaves. | Enforced outward counter-clockwise triangle winding (`a, b, c` and `b, d, c`) in `addTube()` and `addCanopyEllipsoid()`. |

---

## 4. Normal Reconstruction & Shading in Pass 2

Because Pass 2 alters vertex positions dynamically in screen space, the original Pass 1 G-Buffer normals no longer match the extruded micro-relief (blade tips, bark furrows, leaf clusters, and snowdrifts).

1. **Screen-Space Derivative Normals:** `pass2FS` reconstructs the geometric normal of the displaced surface on the fly via cross-product of screen-space camera-relative position derivatives:
   $$\mathbf{N}_{\text{geo}} = \text{normalize}\left(\frac{\partial \mathbf{P}_{\text{rel}}}{\partial y} \times \frac{\partial \mathbf{P}_{\text{rel}}}{\partial x}\right)$$
   flipped if $\mathbf{N}_{\text{geo}} \cdot \mathbf{N}_{\text{base}} < 0$, and blended (`mix(vNormal, geoN, 0.58)`) with the smooth macro normal so curved tree trunks and rolling hills retain smooth shading alongside crisp micro-facets.
2. **Crevice Ambient Occlusion:** Because exact height $h \in [0, 1]$ is preserved per fragment (`vHeight`), root-level crevices receive analytic ambient occlusion `mix(0.32, 1.0, smoothstep(0.0, 0.55, vHeight))` without requiring a separate SSAO pass.