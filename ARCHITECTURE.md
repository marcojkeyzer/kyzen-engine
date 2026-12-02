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
  reduction, no culling), procedural texturing, and a tweakable settings UI.
- **Milestone 2 (DONE, first cut):** Screen-space foliage (SSDM-style) pass on the terrain —
  see `src/engine/renderer/ssdm/FoliagePass.ts`. Renders terrain to a color+depth FBO, then a
  fullscreen pass raymarches a world-anchored grass field in a grass shell. See D3 for details.
- **M2.1 (NEXT):** foliage pass writes perturbed depth so blades occlude dynamic objects
  (`gl_FragDepth`, GLSL3), then tile classification + distance-adaptive steps (M3).
- **Milestone 3 (LATER):** Runtime SDF editing / destruction, worker-thread generation.

---

## D1 — Rendering philosophy: reduce resolution, never cull

**Decision:** Objects are **never distance-culled**. Render distance goes as far as
visibility allows (fog controls the visible horizon). Instead of disappearing, geometry
is **progressively simplified with distance** — high polygon density up close, coarse
density at range.

**Why:** "as far as the eye can see" with thick foliage is the explicit product goal.
Distance culling is the enemy of that. We pay the cost of drawing far geometry but in
*proportionally fewer triangles*, keeping total triangle/vertex count bounded and
predictable while never creating visible "empty" distance.

**Implementation (current, DONE): a world-anchored LOD chunk grid.** The world is divided into
square chunks **locked to a fixed world grid**; each chunk's LOD (vertex density) is chosen by
its distance from the camera. Key property: a given world point ALWAYS renders at the same
resolution and height, regardless of camera position. All chunks of a LOD band are merged into
one geometry (one draw call per band), so five bands ≈ five draw calls.

**Why we abandoned the camera-centered clipmap (worked, then rejected):** an earlier version used
concentric rings centered on the camera. Because ring boundaries sweep across the world as you
pan, the SAME world point gets sampled at DIFFERENT resolutions over time — the terrain appeared
constantly "pulled up/down" (fine ring over a peak vs coarse ring) and distant terrain "jumped".
Snapping/grid-geomorphing reduced but could not remove that, since it's inherent to a
camera-centered window. **World-anchored chunks remove it by construction.** (A naive clipmap also
bundles all LOD resolution changes into a few big transitions; chunks distribute them per-chunk.)

**Seam handling (DONE, two complementary fixes):**
1. **Boundary snapping:** a finer chunk's boundary row that faces a coarser neighbor is snapped onto
the coarser grid at build time, so both sides share coincident vertices along the whole seam → no
T-junction cracks.
2. **Coarse-edge skirt:** at a band boundary, the fine and coarse chunks of *different sizes* overlap
by design (variable-size chunk LOD can't tile a curved boundary without overlap). The coarse chunk's
inner edges are displaced DOWN in the shader (per-vertex `aSkirt`) so they can't poke up through the
fine surface — removing the visible "ring" at the overlap. Depth is a live UI setting (`Seam skirt`).

Known limit: because variable-size chunks inherently overlap at LOD boundaries, this is a mitigation,
not perfection. A fully airtight alternative is unified-size chunks or quadtree-block LOD (no overlap
by construction); that's a larger rewrite left as an option if seams remain.

**Remaining refinement (logged, not yet done):** when a chunk crosses an LOD-band boundary it
regenerates at a new density — a small discrete "pop" (now crack-free thanks to skirts). Future:
per-vertex geomorphing so band transitions blend instead of popping (Transvoxel-style), and an
optional skirt for the outermost render edge.

**Verification (DONE):** see `scripts/playtest.mjs` — headless-Chromium/SwiftShader harness that
captures shader errors, measures frame-to-frame stability (drift = 0 when still), drives the
camera + sliders, and records pixel statistics + screenshots.

**Later refinement (logged, not yet done):** vertex-shader geomorphing and transvoxel-style
seam stitching for even cleaner boundary transitions, and non-linear (power) vertex
distribution so density falls off faster with distance.

---

## D2 — Procedural world over baked assets

**Decision:** The world is **generated deterministically from math + a seed**, not
authored as static meshes. There are **no texture asset files** — all color/detail is
procedural in the shader from world-space noise.

**Why:** guarantees infinite, non-repeating terrain; keeps the repo tiny; every setting
becomes a live tweakable parameter; aligns with the "reduce resolution / procedural LOD"
goal (the same math drives every LOD ring, so they always match).

**Scope:** terrain height + albedo + slope-based grass/foliage are all procedural now.
Dedicated foliage *geometry* (grass blades, leaves) will come as the SSDM-style pass.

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

**How it will work (Milestone 2), our design:**
1. **Pass 1 — Coarse G-Buffer:** render the low-poly terrain to a G-Buffer
   (camera-relative world position, world normal, material/foliage ID, displacement params).
2. **Pass 2 — Screen-space displacement:** displace an indexed screen-space grid in world
   space using a **world-space anchored** procedural density field, writing perturbed depth.
3. **Anchoring is world-space, never mesh UVs** — so when LOD changes or terrain deforms,
   grass stays put (no swimming).

**Deliberate divergences from the research (things we think we can do better):**
- We anchor foliage by **3D world position** from the start, so LOD/deformation changes
  are safe by construction (the research stresses this is critical — we bake it in).
- We'll gate foliage with **distance-adaptive raymarch steps** (dense near, cheap far),
  and only write depth in the near field so Early-Z stays enabled mid/far field.
- We keep foliage as a **screen-space micro-*detail*** layer rather than full silhouette
  replacement; this avoids the research's silhouette-extension artifacts entirely.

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
same object every frame (cheap), so UI changes take effect immediately.

---

## D6 — Commit policy

- Commits are **broad strokes**, after a feature is **confirmed to work**.
- Messages are **short and summarized** (not essays). Example: `Procedural clipmap terrain + settings UI`.
- We don't commit work-in-progress that doesn't run.

---

## Roadmap (in dependency order)

- [x] **M1:** Procedural clipmap terrain (distance-based LOD, no culling) + procedural texturing + settings UI.
- [ ] **M1.5 (optional, deferred):** overlap-free LOD via uniform-size or quadtree-block chunks — removes LOD-band seams by construction. Contained to `Terrain.ts`; not required to proceed.
- [x] **M2:** Screen-space foliage (SSDM-style) pass: FBO capture → world-anchored screen-space grass raymarch (`FoliagePass`).
- [ ] **M2.1:** grass pass writes perturbed depth (`gl_FragDepth`) so blades occlude objects.
- [ ] **M3:** Tiled foliage classification (skip sky/rock tiles) + distance-adaptive raymarch steps.
- [ ] **M4:** Seeded 3D SDF world (overhangs, caves) + destruction deltas + re-extraction.
- [ ] **M5:** WebGPU renderer backend behind the same `Renderer` interface.
- [ ] **M6:** Worker-thread / compute chunk generation, zero-alloc buffer pool.