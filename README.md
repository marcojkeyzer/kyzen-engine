# Kyzen Engine

Kyzen is a procedural 3D engine. The primary goal is a **full standalone desktop rebuild
for maximum rendering performance**, starting on Linux. The cross-compatible browser
version remains independently runnable and serves as the feature and visual reference.

## Standalone native port

The [Linux C++/Vulkan port](native/README.md) builds a separate `native/build/kyzen-native`
executable. It currently runs a seeded terrain flyover with a live performance HUD
and a CPU/GPU benchmark; it is not yet at feature parity with the browser app. The
browser version remains available through `npm run dev`.

## Low-latency presentation

The default renderer now alternates heavy SSDM frames with half-motion-vector generated
frames and applies a camera-relative 6-DoF reprojection grid before presenting.
**Kyzen → View → Presentation** offers base, warp-only, and 2×–32× frame-gen modes,
prediction strength, overscan, draw-ahead, and timing readouts. Navigation/cached
heightfield collision run on an independent 240 Hz fixed-step accumulator.

See [PRESENTATION.md](PRESENTATION.md) for controls, resource flow, validation commands,
and important timing/visibility limitations. In particular, this is forward prediction,
not future-frame interpolation; exact animated-deformation motion is not yet tracked.
The browser-composited settings panel stays sharp regardless of render scale. Built-in
scenes and **Manage named scene presets** are available in the Kyzen panel.

## Browser architecture

The browser core is **renderer-agnostic**. Engine systems (loop, clock, scene, future ECS/physics)
depend only on the small [`Renderer`](src/engine/renderer/Renderer.ts) interface, never on a
specific GPU API. That interface is what lets us swap backends:

- **Now:** Three.js (WebGL2) — works on essentially every device.
- **Deferred browser work:** WebGPU or WASM. Standalone performance work goes into
  `native/` and does not depend on the browser renderer interface.

Performance levers planned: instanced/dynamic batching, GPU-driven culling, fixed timestep
+ interpolation, and low draw-call overhead (WebGPU's strength).

## Getting started

```bash
npm install     # install dependencies
npm run dev     # start the dev server (opens http://localhost:5173)
```

Or build for production:

```bash
npm run build     # type-check + bundle to dist/
npm run preview   # serve the production build
```

Fly from a meadow into seeded mountain ranges with snowy ridges and carved valleys.
The low-poly terrain uses a world-anchored, stitched LOD grid. In the **Settings** panel
(top-right), use **Terrain** to change the seed, mountain range scale and coverage, ridge
sharpness, valley incision, and render range. The world seed also places **Meadow**,
**Dry Steppe**, **Wetland**, and **Highland** regions. Warped borders interleave nearby
biomes in narrow transition zones. Meadow margins still separate wetlands from dry or
upland regions. **Terrain → Biome region size** goes up to 32 km. Turn off
**Procedural biomes** to use a single active biome everywhere (Meadow if available).
Use **+ Add biome** to copy an existing biome's settings and climate into a named region.
Up to eight biomes can be active; **Remove biome** takes a profile out of the world without
changing a previously saved custom scene.

Each biome tab has collapsible **Grass**, **Fescue**, **Tall Grass**, **Wildflowers**,
**Trees**, **Snow**, **Stone**, **Dirt**, and **Particles** sections. Plants share the SSDM grid,
but each type's density, height, variation, and stiffness are editable per biome. Open **Grass → Grass
tint** or **Particles → Color** for the live-preview colour wheel, brightness, RGB, and hex controls.
Apply keeps the colour; Cancel restores the previous one. Particles also
have local density, size, opacity, and swirl speed. **View → Airborne particles** controls
their overall amount; the local density can go up to 60, allowing up to 102,000 candidates.
Off-screen particles skip biome and motion calculations.

The top-level **Wind** tab controls wind across biomes, including foliage, clouds, and
airborne particle drift. An existing scene's unprefixed wind settings carry over;
old biome-specific wind overrides are ignored. Plant stiffness and particle appearance
still follow their local biome. Snow, stone, and dirt stay still. **View → Global SSDM height boost** changes the distant relief height without
changing lighting. **View → SSDM range** fades the effect out before 700 m by default and
skips displacement work farther away. Mipmapped material shading takes over at distance,
so tufts, snow drifts, stone fractures, and soil grain stay textured without displacement.
Set the range to **0** for geometric relief with no distance fade, including on the
terrain proxy. With gradual distance downscaling enabled, each resolution layer captures
its own depth and material IDs and draws geometric SSDM before compositing. The SSDM grid
uses one-pixel spacing at moderate resolutions and caps the number of vertices at larger
sizes. Raise **View → Screen grid (px)** to trade more detail for speed.

**View → Uncapped FPS** is on by default. **Smooth navigation** display-paces camera
movement and drag-to-look, then returns to unpaced frame submission when idle. Disable
Uncapped FPS to use display pacing all the time, or disable Smooth navigation to stay
uncapped while moving. Terrain uses GPU-instanced tiles; the CPU clips tile rows to the
view frustum before packing instances. Crossing a terrain boundary updates ring bounds
rather than rebuilding meshes. **View → Adaptive render resolution** reduces the internal
resolution under sustained load and recovers gradually when there is headroom.
**Render resolution (%)** sets its ceiling, or the fixed resolution if adaptive mode is off.
Presentation is still controlled by the browser and monitor.

The sun has its own coarse, depth-only terrain pass, so mountains outside the camera’s
render range can still block sunlight. **Distant terrain shadows** controls the wide pass.
The forest automatically extends the ground with a lightweight 256 m heightfield ring
beyond the normal range. Use **Terrain → Distant terrain without forest** to keep that
ring when the forest is disabled. It stitches into the last detailed ring, has real depth
and parallax, and uses simplified shading.
At **Render range = 0.25**, use the proxy to keep coarse, world-aligned grass, snow, rock,
and soil relief textures beyond the detailed terrain. The proxy also participates in
geometric SSDM when **SSDM range = 0**.
**Terrain → Terrain & forest horizon (km)** extends the horizon out to 96 km without
increasing nearby geometry density. Long views switch to a stitched outer ring with
1,024 m vertex spacing, so the farthest terrain uses 1/16 as many tiles per square kilometre.
**View → Horizon haze (%)** defaults to 20%; lower it to reveal distant ridges without
changing the haze in the first kilometre.
**Farthest render scale (%)** defaults to 100% for a sharp horizon. Lower it to reduce
the resolution of distant terrain and trees. The renderer
crossfades from full resolution through an intermediate resolution, beginning at
**Downscaling starts at (m)** and reaching the minimum at **Farthest scale reached at (m)**.
Set the scale to 100% to disable both reduced-resolution passes.

Controls: **drag to look**, **WASD/arrows** to move, **F** toggles fly/walk, and **T**
toggles third person. **Shift** sprints; **Space** jumps when walking or rises when flying;
**Ctrl** descends when flying. Scroll still changes fly speed (up to **100,000 m/s**).
The **Player** tab has walk/fly speed, jump height, capsule radius and height, camera FOV,
third-person mode, and a debug collider. Walking follows the terrain and presses down
SSDM foliage, snow, and dirt. Each exposed layer has its own contact displacement and
rebound controls, with fine steps near zero. At **0 rebound**, footprints don't fade
over time; they remain in the session's trail when you leave and return.

Use **Copy** next to a biome setting or **Copy section…** inside a subsection to copy
those values to multiple active biomes at once. **Save biome preset** keeps a biome's
current settings as its browser-local default for future built-in scenes. Scene presets still set the whole world and camera.
**Manage named scene presets** adds, saves, loads, and removes browser-local named scenes.
A snapshot includes every setting, the active biome roster, all biome profiles, and the
player/camera pose. Loading it does not replace the biome-default library. The legacy
**Custom preset** slot and built-in preview buttons are still available.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the full architectural decisions log.
After `npm run build`, run `node scripts/profile-impostors.mjs` to compare the isolated
Jungle Overlook card pass with the current and previous blend cutoffs, half the distant
submissions, nearest-view selection without blending, a fixed baked side view, the
far-card tier, and fast single-tap shadows. The
benchmark also checks that frustum culling reduces submissions without changing visible
pixels. Overlap counts ignore scene occlusion; the timings are pass costs, not frame times. Check the reported GPU adapter; `--software` explicitly uses SwiftShader.

Run `npm run playtest` for Chromium checks of terrain tiling, seeded ranges, material
depth, selective wind, plant varieties and height variation, and settings tabs.

For future tree and understory cards, [`createCutoutTexture`](src/engine/renderer/three/CutoutTexture.ts)
builds coverage-preserving mipmaps from standalone RGBA images. Pass the same cutoff
(default `0.5`) to the material's `alphaTest`. The existing terrain and SSDM shading
share an opaque, mipmapped grain texture baked once at startup. Terrain height, relief
displacement, and SSDM depth and material IDs aren't mipmapped. Run `npm run test:mipmaps`
(Node 22+) for the texture fixtures.

## Waterways and shores

Load **Waterways** to see an archipelago with winding rivers, tributaries, and
lakes. In the **Water** tab, **Generate water & shorelines** enables it without
changing existing dry presets. Ocean, rivers, and lakes can each be switched off.
**Island scale** changes the distance between island groups as well as their size;
**Island fullness** changes how much of that space is land. Above 100% the islands
can grow together, and at 300% the ocean closes completely while rivers and lakes stay.
The world seed changes island shapes, orientation, and drainage. Sea level, channel
width, grade, and lake radius reshape the terrain. Beach and river/lake sand have separate
controls for width, color, SSDM relief height, and texture scale. Sand darkens near the
waterline and replaces grass and tree planting there.

**Water → Screen-space reflections** uses the visible terrain, trees, and other opaque
objects without rendering the scene twice. Adjust **Reflection strength**, **Reflection
reach** (up to 50 km), and **Reflection steps**. The reach is a ray limit, not a guarantee
that off-screen or occluded scenery can be reflected. Misses fall back to sky and clouds.
**Wave displacement** adjusts screen-space surface relief up to 20 m; **Player ripples** sets how
strongly footsteps and landings disturb shallow water. The seeded drainage is procedural,
not a fluid simulation. Collision follows the carved bed; there is no swimming physics.

## Clouds

The **Clouds** tab controls the volumetric layer's coverage, density, height, thickness,
blob size, and march steps. Clouds render at half width and height and are clipped by
scene depth. They drift with global wind speed and direction; **Wind influence**
scales that motion without changing the wind elsewhere. Set it to 0 to hold
the clouds still.

## Forest and tree profiles

Choose **Scene presets → Jungle overlook** to survey the canopy or **Under the jungle
canopy** for a ground-level view (**F** to walk). **Terrain → Forest** is the master
switch. Under each biome’s **Forest** section, set **Forest density**, **Forest treeline**,
and **Maximum planting slope**. The slope is measured from horizontal across a four-meter
footprint around each root. Set a biome’s density to zero to leave it treeless.
Existing meadow presets leave trees off.

Profiles are edited in the **Trees** tab. Use a profile’s **Spawns in** checklist to
assign it to one or more biomes; changes to the tree apply in all checked biomes. Each
biome can hold up to six profiles. A tree with no checked biomes is kept in the library
and does not spawn. **Duplicate tree** makes an independent, initially unassigned copy.
Height, crown shape, leaves, branches, color, SSDM relief, and planting controls are
available on every profile, including Broadleaf, Pine, and Birch. Profile assignments
and unassigned trees are preserved in named scenes.

The renderer depth-bakes eight sides and an overhead view from each mesh. The impostors
use the baked surface normals to respond to sunlight the same way the mesh does. The
handoff scales with each planted tree's height and width, so larger trees keep their meshes
visible farther out. Each tree switches as a whole at a staggered distance, avoiding
speckled gaps between mesh and card silhouettes. Cards at least about 48 rendered pixels
across can blend adjacent baked views; smaller cards still select from the full set of
angles but only sample the nearest one. Baked normals and relief fade out between about
32 and 16 rendered pixels, and far cards use a single-tap shadow lookup. Four world-distance impostor bands feed into
stand snapshots farther out. **Terrain → Individual tree reach (m)** adjusts how far
meshes and cards are drawn; lowering it leaves the distant forest in place. Reducing
render resolution favors cheaper cards without changing planting or the density bands.
Offscreen card tiles are skipped by the camera draw;
planting and shadow casters are not clipped to the camera. For the far canopy, each
biome gets two depth-baked overhead snapshots of 64 m stands built from its current
meshes. Their crown gaps, colors, and normals are filtered over distance and spread
through the existing planting field. The two snapshots are rotated and mixed in world
space to break up repetition. The near proxy shades those snapshots directly on
its slopes, with anisotropic filtering to keep crown detail visible across grazing
angles. The outermost ring uses aggregate grove coverage and canopy color. Tiny cards
fade into the groves rather than leaving dark specks. The forest follows **Terrain & forest horizon (km)**
independently of **Render range**. **Jungle overlook** shows this with a 10 km reach,
0.25 render range, and light atmospheric haze.
Camera movement only replants new root slots or roots whose terrain triangle changed.
Nearby tree shadows
fade into a softer projected approximation at distance, and both use terrain shadows.
Open **SSDM texture** inside any tree profile to adjust leaf relief, bark relief, texture
density, and relief shading. Bark uses fractured plates and lengthwise fibers; foliage uses
overlapping leaf shapes with veins. Mipmapped tints and micro-normals add finer detail
without increasing the mesh or grid density. SSDM samples the unbent surface so bark
and leaf patterns follow the tree in the wind. The mesh material blends into wider
patterns as pixel footprints grow, so the texture continues beyond geometric relief.
Resolved impostors use the same material shading with a baked bark/leaf mask. Geometric
relief stays within the captured tree silhouette instead of growing loose fragments.
Nearby trees share the grass capture and displacement grid,
so this adds no separate fullscreen pass. Fine detail fades as it becomes too small to
resolve; distant impostors retain the baked silhouettes. The global **Wind** settings
sway both mesh trees and impostors while keeping their roots fixed. Trunk collisions and separate
jungle understory meshes are not implemented.

## Screenshots

Choose **Scene presets** in the settings panel to load the camera and settings from any of these shots:

- [Mountain overlook](screenshots/mountain-overlook.webp) — a valley framed by snow-covered ranges
- [Meadow overview](screenshots/meadow-overview.webp) — a wide view with lighter fog
- [Ground-level grass](screenshots/grass-ground-level.webp) — a close look at the blades
- [Tall grass](screenshots/tall-grass.webp) — wind-bent grass in low, angled sunlight

Run `npm run screenshots` to regenerate the gallery from the same in-app presets.
The capture script freezes the wind at a fixed phase so the images are reproducible.

## Project layout

```
src/
  engine/
    core/            # renderer-agnostic systems (Clock, GameLoop)
    settings/        # typed settings store (D5)
    ui/              # dependency-free settings panel
    world/           # Terrain (procedural clipmap LOD, procedural texturing)
    renderer/        # Renderer interface + backends (three/…)
    Engine.ts        # engine facade (loop + renderer)
  app/
    main.ts          # bootstrap: renderer + settings + terrain + engine
```

## Roadmap

**Active: standalone native rebuild.** See the [detailed roadmap](ARCHITECTURE.md#native-roadmap-active-in-dependency-order).

- [x] **N0:** Separate Linux C++/Vulkan executable with a terrain flyover and GPU timings.
- [ ] **N1 (next):** Match seeded terrain, biomes, stitched clipmap LOD, and horizon rendering.
- [ ] **N2:** Port water, atmosphere, vegetation, SSDM, global wind, and particles.
- [ ] **N3:** Port movement, settings, and scene presets with non-destructive browser export/import.
- [ ] **N4:** Port Depth LSR and tunable frame generation; measure latency separately from cadence.
- [ ] **N5:** Tune matched full scenes on hardware and package the Linux standalone release.

**Browser milestones (retained; new features deferred during the native port):**

- [x] **M1:** Procedural clipmap terrain (distance-based LOD, tile-level frustum culling) + procedural texturing + settings UI
- [x] **M2:** Screen-space foliage (SSDM): terrain capture → world-anchored displaced grid (`FoliagePass.ts`)
- [x] **M2.1:** Terrain and grass write consistent depth for later forward objects
- [ ] **M3:** Tiled foliage classification without distance-based grass blending
- [ ] **M4:** Seeded 3D SDF world (overhangs, caves) + destruction deltas
- [ ] **M5:** WebGPU renderer backend behind the same `Renderer` interface
- [ ] **M6:** Worker-thread / compute chunk generation

MIT License.