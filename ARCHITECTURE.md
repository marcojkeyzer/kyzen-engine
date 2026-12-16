# Kyzen Engine — Architectural Decisions Log

> **Purpose:** this file is the living record of every architectural decision for
> the engine. When we decide something, we log it here *before* moving on. When a
> decision changes, we update the entry and note the superseding one. If we're
> ever unsure *why* we built something a certain way, this is the first place to look.
>
> Source of inspiration: the research notes in [`research/`](research/). We treat
> those as **inspiration only** — every decision below is our own synthesis, and we
> deliberately improve on or diverge from them where we think we can do better.

---

## Status

- **Milestone 1 (DONE):** Procedural clipmap terrain with distance-based LOD (resolution
  reduction, tile-level frustum culling), procedural texturing, and a tweakable settings UI.
- **M2 / M2.1 (DONE):** SSDM terrain foliage with world-anchored screen-grid displacement
  and logarithmic depth; supersedes the original fullscreen raymarch. See D3.
- **N0 (DONE):** Standalone Linux C++20/Vulkan terrain prototype and GPU timing baseline.
- **N1 (NEXT):** Match the browser's seeded terrain, biomes, and moving LOD using
  reproducible scene fixtures. The native rebuild is the primary track (D8); the
  browser version remains independently runnable.

---

## D1 — Rendering philosophy: reduce resolution, not distance

**Decision:** Objects are **never distance-culled**. Render distance goes as far as
visibility allows (fog controls the visible horizon). Instead of disappearing, geometry
is **progressively simplified with distance** — high polygon density up close, coarse
density at range.

**Why:** "as far as the eye can see" with thick foliage is the explicit product goal.
Distance culling is the enemy of that. We pay the cost of drawing far geometry but in
*proportionally fewer triangles*, keeping total triangle/vertex count bounded and
predictable while never creating visible "empty" distance.

**Implementation:** world-anchored, nested rectangular bands of square chunks. Each fine
band's outer rectangle aligns to the next coarser chunk grid and is exactly that band's inner
hole. Each point in the footprint belongs to one band. Sampling stays on a fixed world grid
as the camera moves, though a point can change resolution when a band crosses it. Each band
instances one immutable tile. The CPU tests conservative tile height bounds against the
camera frustum and packs the visible ring-relative coordinates into a reusable instance
buffer for each band. A stationary view reuses the list; movement never rebuilds meshes.
Frustum culling drops off-screen work, not distant visible terrain. Each ring also
projects from a ring-local mesh origin via a CPU-computed model-view transform;
large world offsets do not enter the GPU projection.

**Seam handling:** the shader identifies odd fine-edge vertices and interpolates the height
of their two coarse endpoints, so the meshes meet without collapsing vertices. All adjacent
bands use the same aligned boundary.

**Remaining refinement:** changing LOD can still cause a discrete height pop; geomorphing
could blend between densities. Very high render ranges still increase GPU work.

**Verification:** `scripts/playtest.mjs` checks complete ring layouts for holes and overlap,
validates the visible subset and updates on camera rotation, and verifies that flying at
maximum range reuses the geometry and instance buffers.

---

## D2 — Procedural world over baked assets

**Decision:** The world is **generated deterministically from math + a seed**, not
authored as static meshes. There are **no texture asset files** — all color/detail is
procedural in the shader from world-space noise.

**Why:** guarantees infinite, non-repeating terrain; keeps the repo tiny; every setting
becomes a live tweakable parameter; aligns with the "reduce resolution / procedural LOD"
goal (the same math drives every LOD ring, so they always match).

**Scope:** the seeded world field in `MountainField.ts` builds regional range belts from
warped ridged noise, secondary crags, and analytic valley incision. This is a procedural
landform model, not a hydraulic erosion simulation. There is a small starter basin but no
hand-placed mountain. Geometry and analytic biome slopes sample the same field in world
space. Fine stitch vertices still interpolate the same coarse endpoints (D1), regardless of
seed or terrain settings. Altitude and slope set the snowline and rock exposure; procedural
coverage determines meadow and bare soil. Each fragment selects exactly one material with
world-space thresholds, so irregular boundaries stay sharp. Warm sunlight and cool sky
light shade the terrain. Height-based haze softens distant terrain more strongly near the
ground than at altitude, and blends into the same sky gradient drawn behind the terrain.
The View slider reserves more of its track for clear conditions. Zero disables both haze
and the distant terrain-edge fade, so the edge of the loaded grid can become visible.
Regional biome IDs come from seeded, warped climate cells in `BiomeField.ts`. Moisture
and an upland field choose the candidate; incompatible neighbors get Meadow buffers.
Along warped borders, a world-anchored patch field interleaves the neighboring profiles,
and grass tint fades between them. Material masks remain one-hot. The rules are stateless,
so terrain and particles agree regardless of generation order.
Each climate selects deterministically among its active biome profiles; if none remain it
uses the active fallback. The capture stores the stable biome slot as a byte, even when
a profile is added or removed.

**Later refinement:** a seeded 3D noise / SDF so the world is *volumetrically*
defined (terrain overhangs, caves) and destruction-ready. Right now height is a 2D
field (`y = height(xz)`).

---

## D3 — SSDM-style foliage is screen-space, not geometry

**Decision (direction):** Micro-detail foliage (grass blades, leaf clusters, moss) will
be rendered **in screen space** by extruding virtual micro-geometry out of a coarse
G-Buffer, rather than spawning millions of real foliage triangles.

**Why:** The cost is `O(viewport pixels)` not `O(world area)`, and it's decoupled from
mesh LOD — you can have thick foliage *and* low triangle counts, which is exactly the
"D3 + D1" combination the product needs.

**How it works (implemented), our design:**
1. **Capture:** render terrain and nearby tree meshes to one WebGL2 multiple-render-target
   buffer at drawing-buffer resolution. Attachment 0 holds lit linear RGB. For terrain,
   attachment 1 holds one-hot material IDs and attachment 2 selects the biome's relief.
   Tree pixels use those channels for a surface normal, a tree profile and root ID, and a
   leaf/bark code instead. Sky has no material or depth. Distant tree impostors and airborne
   particles draw after relief, depth testing against the final surface.
2. **Blit:** copy every pixel's color (converted to output color space) and depth
   (`gl_FragDepth`, `AlwaysDepth`). The depth test must be enabled even for an unconditional
   copy. Never reproject the base terrain through the grid: that caused stacked texture rows.
3. **Displace:** reproject one indexed screen grid (default 1 px at moderate resolutions) with material-specific
   relief for grass, snow drifts, stone fractures, soil aggregate, leaves, and bark. Trees use
   the same grain texture and grid, but lift along the captured surface normal and reject
   bridges between root IDs. The materials have
   separate height, frequency, and shading controls. Capture, displacement, and later passes
   use the same logarithmic depth. At silhouettes, anchor sky-adjacent vertices to real ridge
   samples. Reject fragments that bridge unrelated depth layers, materials, or foliage biomes.
   When a projected grid cell spans several plants, use broad canopy relief instead of
   point-sampling individual stems. Terrain grain and relief shading also filter noise
   by pixel footprint, so distant surfaces keep coverage without subpixel shimmer.
   Fine visual detail uses a bounded, mirrored world phase reconstructed from camera-local
   offsets and an integer noise hash. It repeats every 16,384 m without wrapping terrain,
   biome positions, or the contact archive. Nearby contacts are uploaded camera-relative.
4. **Wind:** advect spatial gust fronts with a prevailing wind and curl-like eddies. Ground
   shelter, canopy height, slope, plant stiffness, and tip flutter affect bend; the blade
   loses vertical height as it leans. Grass relief and meadow plants move; snow, stone,
   and dirt stay static. A two-texel GPU pass selects the camera's dominant biome for
   all wind in view and integrates continuous particle travel without CPU readback.
   Distant wind favors broad gusts over small flutter and carries a moving canopy sheen.
   Engine time drives the wind; screenshot capture fixes its phase.
5. **Shade at a fixed world scale:** one global SSDM height boost applies to every material
   and foliage type, with fine control at the low end and a maximum of 200. The boost starts
   beyond the close-up zone and approaches its maximum smoothly rather
   than stopping at a fixed distance. It stretches only projected height and depth;
   lighting and haze still sample the unscaled relief.
6. **Meadow varieties:** fescue, tall seed grass, and wildflowers use the same SSDM grid
   and grass capture mask as the regular canopy. World-seeded clumps select distinct
   height profiles; the highest profile at an anchor determines the displacement. The
   flower profile folds the grid into a narrow stem and a petal-shaped cap. Wind, depth,
   and haze still go through the shared pass. There are no separate plant meshes.
7. **Contact:** grounded footsteps enter a sparse archive of world-space stamps. SSDM only
   uploads nearby stamps. Each plant, snow, and dirt compress and rebound independently;
   zero rebound has no time decay. The player's capsule draws after SSDM, so it cannot be
   mistaken for terrain in the capture.

**Deliberate divergences from the research (things we think we can do better):**
- We anchor foliage by **3D world position** from the start, so LOD/deformation changes
  are safe by construction (the research stresses this is critical — we bake it in).
- Painted and displaced terrain share procedural material masks. Reconstructed triangle
  normals steer displacement but never veto the continuous biome classification.
- Multi-pass rendering runs with `renderer.autoClear = false` + explicit sky-colored
  clears (a raw `render(mesh)` auto-clear uses a stale black clear color and wipes passes).
- Foliage is still a **screen-space micro-detail** layer. Its silhouette can rise above
  the ground, but the grid must attach to captured terrain rather than extruding sky.

---

## D4 — Renderer-agnostic core + pluggable backends (unchanged from D0)

**Decision:** Core systems (loop, clock, settings, world math) depend only on the small
[`Renderer`](src/engine/renderer/Renderer.ts) interface. The Three.js/WebGL2 backend is
the current one; a WebGPU backend can be added behind the same interface, and hot systems
can be moved to WASM later.

**Consequence:** the terrain/foliage *world* is written against math + the Three backend
for now, but the *settings* and *architecture* are backend-independent. When we add WebGPU,
the world-generation math ports directly.

---

## D5 — All settings live-tweakable in the UI

**Decision:** Every tunable aspect of rendering is exposed in an on-canvas settings panel
and reads through one `Settings` store. No hard-coded magic numbers for anything the user
could reasonably want to change.

**Why:** this is a tech-art playground — iteration speed is the whole point. Live-tweak
everything from terrain amplitude to LOD density to fog distance to foliage color.

**Implementation:** a minimal dependency-free DOM panel bound to a typed `Settings` object
([`src/engine/settings/Settings.ts`](src/engine/settings/Settings.ts)). Backends read the
same object every frame (cheap), so UI changes take effect immediately. Biome tabs group
foliage, surface materials, and particles. Terrain, View, and Wind hold global controls;
the Player tab holds movement, collision, and camera controls. Walking
updates XZ every frame and eases toward async ground samples of the same finest terrain
triangles, including a rounded capsule footprint. The uncapped loop queues one render task at a time, without waiting for display refresh.
A non-blocking WebGL fence prevents a backlog when the GPU is busy. Smooth navigation uses
display pacing during movement and throttles motion persistence; hidden tabs pause either loop.

[Scene presets](src/app/scenePresets.ts) apply a complete settings snapshot and a camera
position and target. Saved biome defaults overlay built-in scene profiles. The custom slot
stores the complete scene, including the biome roster, all profiles, and the player/camera pose,
independently of the biome-default library. Named scenes use the same complete snapshot format. Biome colors are stored as numeric sRGB hex
values. The top-layer color wheel updates render settings during a drag, but only Apply
persists the change; cancelling restores the original value.
`npm run screenshots` activates the same preset buttons in Chromium and uses their IDs as
gallery filenames; there is no separate list of screenshot poses.

---

## D6 — Commit policy

- Commits are **broad strokes**, after a feature is **confirmed to work**.
- Messages are **short and summarized** (not essays). Example: `Procedural clipmap terrain + settings UI`.
- We don't commit work-in-progress that doesn't run.

---

## D7 — Session continuity: keep a `CONTEXT.md`

**Decision:** Keep a short, hand-edited `CONTEXT.md` at the repository root that records the
*current task*, *recent decisions*, *known blockers*, and *next concrete step*. Read it at the
start of every session, update it whenever the task changes, and treat it as the canonical
session-to-session memory bridge.

**Why:** This agent has no persistent memory across restarts. `ARCHITECTURE.md` records stable
decisions, but it is too heavy for the rapidly changing "what am I doing right now" state. A
dedicated context file lets work resume in the middle of a milestone without re-discovering the
roadmap.

**Rules for `CONTEXT.md`:**
1. Keep it under ~60 lines. No prose essays.
2. Sections: `Current task`, `Status`, `Recently done`, `Next step`, `Blockers`, `Notes`.
3. Update it immediately when a milestone shifts or sub-task completes.
4. Do not duplicate `ARCHITECTURE.md`; reference decisions (e.g., "per D3") instead of restating.

**File:** [`CONTEXT.md`](CONTEXT.md)

---

## D8 — Standalone native first, browser version preserved

**Decision:** Rebuild the full application in `native/`, targeting Linux first with
C++20 and Vulkan 1.3. Ship a separately runnable `kyzen-native`, not a browser wrapper.
Keep the TypeScript/Three.js app runnable in place as a compatibility build and feature
reference. Do not change or remove its stored presets to make the two apps coexist.

**Why:** Maximum desktop rendering performance is the priority. Native Vulkan lets us
control GPU memory, submission, synchronization, and presentation directly. It does not
guarantee a speedup. Port the visible behavior first, then optimize measured bottlenecks
without silently lowering output resolution, horizon clarity, or scene detail.

**Verification:** Use shared fixtures with fixed seeds, settings, resolution, and camera
paths. Record CPU/GPU median and tail frame times, fresh render cadence, and output quality
with frame gen off before measuring presentation latency and generated cadence separately.
The prototype terrain-only run is an early native baseline, not feature-parity evidence.

## Native roadmap (active, in dependency order)

- [x] **N0 — Executable and measurement:** standalone Vulkan terrain flyover, resize,
  free camera, and warmed GPU timestamp benchmark.
- [ ] **N1 — World foundation (in progress):** the default dry terrain/mountain fields,
  built-in biome regions, adjustable stitched clipmap with parent-grid geomorph and
  filtered displacement/normals, and native performance HUD are implemented. Field
  fixtures and seam tests pass. Scripted Vulkan
  captures and CI smoke tests use offscreen rendering and can run on lavapipe without
  desktop or input access. Still needed: matched browser/Vulkan terrain images and
  timings, including LOD and horizon parity.
- [ ] **N2 — Scene rendering (in progress):** default ocean coastline, seabed carving,
  beach sand, animated water, procedural terrain materials enhanced by embedded CC0
  photographic scans, and a day/twilight sky with
  moving volumetric clouds. GPU-compacted grass grids hand off to filtered meadow
  shading. GPU-compacted trees hand off from close leaf-cutout sprays and meshes to
  depth-correct tree impostors, multi-view grove cards, and a raised canopy out to 10 km. Port inland water, browser tree profiles and assets,
  broader ground scatter, terrain cast shadows, SSDM, and global wind. Validate
  shared depth, silhouettes, and distant detail before tuning.
- [ ] **N3 — App parity (started):** native live settings and terrain walking using GPU probes,
  with scripted menu and movement tests. Still needed: object collision, full toolbar,
  persisted settings, built-in scenes, named scene save/load, and versioned import/export
  that preserves browser saves.
- [ ] **N4 — Presentation parity:** port base, warp-only, and tunable Depth LSR/frame
  generation (including high cadence modes). Verify camera cuts, horizon quality,
  and input-to-display latency; report fresh and generated frames separately.
- [ ] **N5 — Performance and release:** native offscreen benchmarks and per-pass timestamps
  are available. Profile matching full scenes on target GPUs;
  optimize measured CPU and GPU bottlenecks, check regressions, and package a standalone
  Linux release. Investigate other desktop platforms after the Linux baseline is stable.

## Browser roadmap (retained; new features deferred during the native port)

- [x] **M1:** Procedural clipmap terrain (distance-based LOD, tile-level frustum culling) + procedural texturing + settings UI.
- [x] **M1.5:** overlap-free LOD with aligned nested chunk bounds and stitched boundary heights.
- [x] **M2:** Screen-space foliage: terrain capture → world-anchored displaced grid (`FoliagePass`).
- [x] **M2.1:** Blit and grass pass write compatible depth for later forward objects.
- [ ] **M3:** Tiled foliage classification without distance-based grass blending.
- [ ] **M4:** Seeded 3D SDF world (overhangs, caves) + destruction deltas + re-extraction.
- [ ] **M5:** WebGPU renderer backend behind the same `Renderer` interface.
- [ ] **M6:** Worker-thread / compute chunk generation, zero-alloc buffer pool.