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
their overall amount; the local density can go up to 60, allowing up to 51,000 candidates.

The dominant biome at the camera supplies the wind for all visible foliage and airborne
particles. Their other properties still follow their local biome. Snow, stone, and dirt
stay still. **View → Global SSDM height boost** is the only distance-height control and
runs from 0 to 200 without changing lighting. The SSDM grid defaults to one-pixel spacing at moderate resolutions;
raise **View → Screen grid (px)** to trade detail for faster rendering.

**View → Uncapped FPS** is on by default. **Smooth navigation** display-paces camera
movement and drag-to-look, then returns to unpaced frame submission when idle. Disable
Uncapped FPS to use display pacing all the time, or disable Smooth navigation to stay
uncapped while moving. Terrain uses GPU-instanced tiles; the CPU submits only tiles whose
height bounds intersect the view frustum. Crossing a terrain boundary updates ring bounds
rather than rebuilding meshes. Presentation is still controlled by the browser and monitor.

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

## Forest prototype

Choose **Scene presets → Jungle overlook** to survey the canopy or **Under the jungle
canopy** for a ground-level view (**F** to walk). **Terrain → Forest** is the master
switch. Under each biome’s **Trees** section, set **Forest density**, **Forest treeline**,
and **Maximum planting slope**. The slope is measured from horizontal across a four-meter
footprint around each root. Set a biome’s density to zero to leave it treeless.
Existing meadow presets leave trees off.

The forest grows its tree mesh with a procedural trunk, forked limbs and leaf sprays.
Nearby leaves use shader parallax and shallow depth relief. Four mipmapped views baked
from the same mesh blend into camera-facing cards, so trees keep their roots and crown
shape as detail changes. Overlapping LODs dither from meshes to individual cards to grove
cards. At the horizon, sparse normal-sized tree silhouettes sit over a wooded tint on the
terrain; there are no stretched canopy meshes. **View → Distant tree density (%)**
scales the biome's nearby planting rate at the horizon: 100% matches that rate and
0% removes both distant silhouettes and canopy shading. The shading represents
crowns that are too distant to draw individually and leaves terrain depth and material IDs intact. A GPU cache resolves each root’s biome, height, and planting eligibility once
per layout or settings change. The tree geometry is culled in tiles and drawn after SSDM.
Trunk collisions, cast shadows, and separate jungle understory meshes aren't implemented yet.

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