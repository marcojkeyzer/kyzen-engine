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
- **M2 / M2.1 (DONE):** SSDM terrain foliage with world-anchored screen-grid displacement
  and logarithmic depth; supersedes the original fullscreen raymarch. See D3.
- **M3 (NEXT):** Classify tiles to skip empty sky and non-foliage terrain without reducing
  grass detail at range.
- **Milestone 4 (LATER):** Seeded 3D SDF world + runtime editing / destruction.
- **Milestone 5 (LATER):** Worker-thread / compute chunk generation.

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

**Implementation:** world-anchored, nested rectangular bands of square chunks. Each fine
band's outer rectangle aligns to the next coarser chunk grid and is exactly that band's inner
hole. Each point in the footprint belongs to one band. Sampling stays on a fixed world grid
as the camera moves, though a point can change resolution when a band crosses it. Merged chunks
keep it to one draw call per band.

**Seam handling:** fine boundary midpoints interpolate the height of their two coarse edge
endpoints, so the two meshes meet without collapsing vertices. Meshes are prepared one band per
frame and published together; a new inner seam never meets a stale outer seam. This replaces
independent center-distance chunk tests, boundary snapping, and coarse-edge skirts, which could
hide grass at gaps or overlapping edges.

**Remaining refinement:** the change in resolution can still cause a discrete height pop;
geomorphing could blend between densities. On slower devices the first staged layout can take
several frames to appear.

**Verification:** `scripts/playtest.mjs` checks actual merged chunk footprints for holes and
overlap, verifies the atomic swap, and exercises camera movement and stationary rendering in
Chromium/SwiftShader.

---

## D2 — Procedural world over baked assets

**Decision:** The world is **generated deterministically from math + a seed**, not
authored as static meshes. There are **no texture asset files** — all color/detail is
procedural in the shader from world-space noise.

**Why:** guarantees infinite, non-repeating terrain; keeps the repo tiny; every setting
becomes a live tweakable parameter; aligns with the "reduce resolution / procedural LOD"
goal (the same math drives every LOD ring, so they always match).

**Scope:** terrain height, normals, and slope-based grass coverage are evaluated in world
space. Coverage uses the broad height-field slope, not coarse triangle normals. Soil and
rock are footprint-filtered; meadow moisture, dry thatch, and leaf grain retain their detail
at range. Warm sunlight and cool sky light shade the terrain. SSDM adds relief and fine grain
on the displaced grass surface.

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
1. **Capture:** render terrain to a linear RGB + depth target at drawing-buffer resolution.
   Capture alpha stores `1 - grassMask` from the terrain material itself. Sky/opaque
   non-terrain use alpha 1; the composite writes opaque display color.
2. **Blit:** copy every pixel's color (converted to output color space) and depth
   (`gl_FragDepth`, `AlwaysDepth`). The depth test must be enabled even for an unconditional
   copy. Never reproject the base terrain through the grid: that caused stacked texture rows.
3. **Displace:** reproject an indexed screen grid (default 2 px cells) lifted by a world-
   anchored tuft heightfield with lean and fine blade relief. Capture, displacement and
   later forward rendering use Three.js logarithmic depth. At silhouettes, reconstruct
   one-sided normals and snap neighboring sky grid vertices to real ridge samples. Allow
   grass to draw into sky only when its source is on the terrain; reject depth bridges.
4. **Shade at a fixed world scale:** sample the same grass height, lean, coverage, and leaf
   grain at every distance. Do not fade to a shell or blend into coarser clumps. The grid
   still writes displaced depth to the view limit. Fog affects appearance rather than
   geometry. Fixed-scale grass can alias when its detail becomes subpixel.

**Deliberate divergences from the research (things we think we can do better):**
- We anchor foliage by **3D world position** from the start, so LOD/deformation changes
  are safe by construction (the research stresses this is critical — we bake it in).
- Flat and extruded grass share the same procedural material mask. Reconstructed triangle
  normals steer the displacement but never veto the material's grass coverage.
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
same object every frame (cheap), so UI changes take effect immediately.

[Scene presets](src/app/scenePresets.ts) apply a complete settings snapshot and a camera
position and target. Both are saved through the normal settings and camera persistence paths.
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

**File:** [`../CONTEXT.md`](../CONTEXT.md)

---

## Roadmap (in dependency order)

- [x] **M1:** Procedural clipmap terrain (distance-based LOD, no culling) + procedural texturing + settings UI.
- [x] **M1.5:** overlap-free LOD with aligned nested chunk bounds and stitched boundary heights.
- [x] **M2:** Screen-space foliage: terrain capture → world-anchored displaced grid (`FoliagePass`).
- [x] **M2.1:** Blit and grass pass write compatible depth for later forward objects.
- [ ] **M3:** Tiled foliage classification without distance-based grass blending.
- [ ] **M4:** Seeded 3D SDF world (overhangs, caves) + destruction deltas + re-extraction.
- [ ] **M5:** WebGPU renderer backend behind the same `Renderer` interface.
- [ ] **M6:** Worker-thread / compute chunk generation, zero-alloc buffer pool.