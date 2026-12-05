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
sharpness, valley incision, and render range. **Grass**, **Snow**, **Stone**, and **Dirt**
let you adjust each surface's screen-space displacement separately. **Wind** controls
prevailing speed, gusts, shelter, stiffness, and flutter; only grass moves. The default
view is calm; raise **Wind speed** or load **Tall grass** to see it in motion.

Controls: **drag to look**, **WASD/arrows** to move, **Space/Ctrl** up/down, **Shift** sprint,
and the **Reset camera** button (top-left).

Under **Custom preset**, **Save** stores the current settings and camera view in one
browser-local slot. **Load** restores both, even after switching scenes or reopening the
app. Saving again replaces the slot.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the full architectural decisions log.
Run `npm run playtest` for Chromium checks of terrain tiling, seeded ranges, material
depth, selective wind, and settings tabs.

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

- [x] **M1:** Procedural clipmap terrain (distance-based LOD, no culling) + procedural texturing + settings UI
- [x] **M2:** Screen-space foliage (SSDM): terrain capture → world-anchored displaced grid (`FoliagePass.ts`)
- [x] **M2.1:** Terrain and grass write consistent depth for later forward objects
- [ ] **M3:** Tiled foliage classification without distance-based grass blending — *next*
- [ ] **M4:** Seeded 3D SDF world (overhangs, caves) + destruction deltas
- [ ] **M5:** WebGPU renderer backend behind the same `Renderer` interface
- [ ] **M6:** Worker-thread / compute chunk generation

MIT License.