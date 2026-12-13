# Kyzen Engine

A cross-compatible 3D game engine. The goal: **one codebase, runs everywhere** —
desktop, mobile, and console browsers — while leaving the door open to native/WASM
performance when needed.

## Architecture philosophy

The core is **renderer-agnostic**. Engine systems (loop, clock, scene, future ECS/physics)
depend only on the small [`Renderer`](src/engine/renderer/Renderer.ts) interface, never on a
specific GPU API. That interface is what lets us swap backends:

- **Now:** Three.js (WebGL2) — works on essentially every device.
- **Later:** WebGPU backend (same interface), or drop hot systems into WASM (Rust/C++)
  for near-native performance.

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
**Trees**, **Snow**, **Stone**, **Dirt**, **Wind**, and **Particles** sections. Plants share the SSDM grid,
but each type's density, height, variation, and stiffness are editable per biome. Open **Grass → Grass
tint** or **Particles → Color** for the live-preview colour wheel, brightness, RGB, and hex controls.
Apply keeps the colour; Cancel restores the previous one. Particles also
have local density, size, opacity, and swirl speed. **View → Airborne particles** controls
their overall amount; the local density can go up to 60, allowing up to 102,000 candidates.
Off-screen particles skip biome and motion calculations.

The dominant biome at the camera supplies the wind for all visible foliage and airborne
particles. Their other properties still follow their local biome. Snow, stone, and dirt
stay still. **View → Global SSDM height boost** changes the distant relief height without
changing lighting. **View → SSDM range** fades the effect out before 700 m by default and
skips displacement work farther away. Mipmapped material shading takes over at distance,
so tufts, snow drifts, stone fractures, and soil grain stay textured without displacement.
Set the range to 0 for unlimited geometric relief. The SSDM grid
uses one-pixel spacing at moderate resolutions and caps the number of vertices at larger
sizes. Raise **View → Screen grid (px)** to trade more detail for speed.

**View → Uncapped FPS** is on by default. **Smooth navigation** display-paces camera
movement and drag-to-look, then returns to unpaced frame submission when idle. Disable
Uncapped FPS to use display pacing all the time, or disable Smooth navigation to stay
uncapped while moving. Terrain uses GPU-instanced tiles; the CPU submits only tiles whose
height bounds intersect the view frustum. Crossing a terrain boundary updates ring bounds
rather than rebuilding meshes. **View → Adaptive render resolution** reduces the internal
resolution under sustained load and recovers gradually when there is headroom.
**Render resolution (%)** sets its ceiling, or the fixed resolution if adaptive mode is off.
Presentation is still controlled by the browser and monitor.

The sun has its own coarse, depth-only terrain pass, so mountains outside the camera’s
render range can still block sunlight. **Distant terrain shadows** controls the wide pass.
Enable **Terrain → Distant terrain proxy** for a lightweight 256 m heightfield ring beyond
the normal range. It stitches into the last detailed ring, has real depth and parallax, and
uses simplified shading without SSDM displacement or additional forest placement.
**View → Distance softness** adds a smooth, depth-aware filter to distant surfaces.
**Softness starts at** controls where detail starts fading. The foreground and depth stay
sharp, and distant tree textures use coarser filtered mips rather than pixel blocks.
**Distant render scale (%)** controls a separate, smaller terrain and tree buffer. It
starts blending in at **Downscaling starts at (m)** and is smoothly upsampled. Set the
scale to 100% to skip the separate pass and render everything at the main resolution.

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
Run `npm run playtest` for Chromium checks of terrain tiling, seeded ranges, material
depth, selective wind, plant varieties and height variation, and settings tabs.

For future tree and understory cards, [`createCutoutTexture`](src/engine/renderer/three/CutoutTexture.ts)
builds coverage-preserving mipmaps from standalone RGBA images. Pass the same cutoff
(default `0.5`) to the material's `alphaTest`. The existing terrain and SSDM shading
share an opaque, mipmapped grain texture baked once at startup. Terrain height, relief
displacement, and SSDM depth and material IDs aren't mipmapped. Run `npm run test:mipmaps`
(Node 22+) for the texture fixtures.

## Forest and tree profiles

Choose **Scene presets → Jungle overlook** to survey the canopy or **Under the jungle
canopy** for a ground-level view (**F** to walk). **Terrain → Forest** is the master
switch. Under each biome’s **Trees** section, set **Forest density**, **Forest treeline**,
and **Maximum planting slope**. The slope is measured from horizontal across a four-meter
footprint around each root. Set a biome’s density to zero to leave it treeless.
Existing meadow presets leave trees off.

Each biome can hold up to six tree profiles. Click **+ Add tree**, then expand the profile
to edit height, width, branch count, bend, where the branches start, how far they slope,
and how sharply the crown tapers. Leaf shape, foliage fullness, foliage stretch, bark and
leaf colors, trunk and branch thickness, and the shape seed use the same controls on every
tree, including Broadleaf, Pine, and Birch. Individual planted trees still vary in size.
Use mix weight and elevation limits to control where a profile grows. **Copy tree…** adds
independent copies to the selected biomes. Profiles are saved with biome presets and named scenes.

The renderer depth-bakes eight sides and an overhead view from each mesh. The impostors
use the baked surface normals to respond to sunlight the same way the mesh does. The
handoff scales with each planted tree's height and width, so larger trees keep their meshes
visible farther out. Mesh-to-card transitions use a pixel fade; six impostor bands and
filtered lighting make the distant handoffs less abrupt. The far canopy uses projected
crown coverage instead of filling whole groves. Camera movement only replants new root
slots or roots whose terrain triangle changed. Distant bands draw fewer cards where the
canopy already represents the grove. Nearby tree shadows
fade into a softer projected approximation at distance, and both use terrain shadows.
Open **SSDM texture** inside any tree profile to adjust leaf relief, bark relief, texture
density, and relief shading. Nearby trees share the grass capture and displacement grid,
so this adds no separate fullscreen pass. Fine detail fades as it becomes too small to
resolve; distant impostors retain the baked silhouettes. The biome’s **Wind** settings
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

- [x] **M1:** Procedural clipmap terrain (distance-based LOD, tile-level frustum culling) + procedural texturing + settings UI
- [x] **M2:** Screen-space foliage (SSDM): terrain capture → world-anchored displaced grid (`FoliagePass.ts`)
- [x] **M2.1:** Terrain and grass write consistent depth for later forward objects
- [ ] **M3:** Tiled foliage classification without distance-based grass blending — *next*
- [ ] **M4:** Seeded 3D SDF world (overhangs, caves) + destruction deltas
- [ ] **M5:** WebGPU renderer backend behind the same `Renderer` interface
- [ ] **M6:** Worker-thread / compute chunk generation

MIT License.